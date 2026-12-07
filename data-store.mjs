import { DatabaseSync } from 'node:sqlite';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted && ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
    else if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) { row.push(cell); cell = ''; }
    else if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some(Boolean)) rows.push(row);
      row = []; cell = '';
    } else cell += ch;
  }
  row.push(cell);
  if (row.some(Boolean)) rows.push(row);
  const headers = (rows.shift() || []).map((key, index) => index === 0 ? key.replace(/^\uFEFF/, '') : key);
  return rows.map(values => Object.fromEntries(headers.map((key, index) => [key, values[index] || ''])));
}

export function openDataStore(root = process.cwd()) {
  const db = new DatabaseSync(resolve(root, 'store-data.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS refresh_runs (
      run_id INTEGER PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_count INTEGER NOT NULL DEFAULT 0,
      saved_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      notes TEXT
    );
    CREATE TABLE IF NOT EXISTS catalog_releases (
      release_id TEXT PRIMARY KEY,
      artist TEXT NOT NULL,
      title TEXT NOT NULL,
      year TEXT,
      label TEXT,
      format TEXT,
      date_added TEXT,
      notes TEXT,
      discogs_url TEXT
    );
    CREATE TABLE IF NOT EXISTS release_snapshots (
      release_id TEXT NOT NULL REFERENCES catalog_releases(release_id),
      observed_at TEXT NOT NULL,
      rating REAL,
      rating_count INTEGER,
      want_count INTEGER,
      have_count INTEGER,
      for_sale INTEGER,
      lowest_price_rub REAL,
      lowest_price_usd REAL,
      currency TEXT,
      usd_rub_rate REAL,
      videos_json TEXT NOT NULL DEFAULT '[]',
      payload_json TEXT NOT NULL DEFAULT '{}',
      run_id INTEGER REFERENCES refresh_runs(run_id),
      PRIMARY KEY (release_id, observed_at)
    );
    CREATE INDEX IF NOT EXISTS release_snapshots_time ON release_snapshots(release_id, observed_at DESC);
    CREATE TABLE IF NOT EXISTS release_images (
      image_id INTEGER PRIMARY KEY,
      release_id TEXT NOT NULL REFERENCES catalog_releases(release_id),
      image_type TEXT NOT NULL DEFAULT 'primary',
      image_url TEXT NOT NULL,
      thumbnail_url TEXT,
      mime_type TEXT,
      image_blob BLOB,
      fetched_at TEXT,
      run_id INTEGER REFERENCES refresh_runs(run_id),
      UNIQUE (release_id, image_url)
    );
    CREATE TABLE IF NOT EXISTS currency_rates (
      rate_date TEXT NOT NULL,
      currency_code TEXT NOT NULL,
      nominal REAL NOT NULL DEFAULT 1,
      rate_rub REAL NOT NULL,
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      run_id INTEGER REFERENCES refresh_runs(run_id),
      PRIMARY KEY (rate_date, currency_code)
    );
    CREATE VIEW IF NOT EXISTS current_release_data AS
      SELECT s.* FROM release_snapshots s
      WHERE s.observed_at = (SELECT MAX(s2.observed_at) FROM release_snapshots s2 WHERE s2.release_id = s.release_id);
  `);
  return db;
}

export function saveCatalog(db, rows) {
  const insert = db.prepare(`INSERT INTO catalog_releases
    (release_id, artist, title, year, label, format, date_added, notes, discogs_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(release_id) DO UPDATE SET artist=excluded.artist, title=excluded.title,
      year=excluded.year, label=excluded.label, format=excluded.format,
      date_added=excluded.date_added, notes=excluded.notes, discogs_url=excluded.discogs_url`);
  db.exec('BEGIN');
  try {
    for (const row of rows) insert.run(row.ReleaseId, row.Artist, row.Title, row.Year, row.Label, row.Format, row.DateAdded, row.Notes, row.URL);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function startRun(db, { source, requestedCount = 0, notes = '' }) {
  const result = db.prepare(`INSERT INTO refresh_runs (started_at, source, status, requested_count, notes)
    VALUES (?, ?, 'running', ?, ?)`).run(new Date().toISOString(), source, requestedCount, notes);
  return Number(result.lastInsertRowid);
}

export function finishRun(db, runId, { status, savedCount, errorCount, notes = '' }) {
  db.prepare(`UPDATE refresh_runs SET finished_at=?, status=?, saved_count=?, error_count=?, notes=COALESCE(NULLIF(?, ''), notes) WHERE run_id=?`)
    .run(new Date().toISOString(), status, savedCount, errorCount, notes, runId);
}

export function saveReleaseSnapshot(db, releaseId, data, { observedAt = new Date().toISOString(), runId = null } = {}) {
  const snapshot = {
    ...data,
    videos: data.videos || [],
  };
  db.prepare(`INSERT INTO release_snapshots
    (release_id, observed_at, rating, rating_count, want_count, have_count, for_sale,
     lowest_price_rub, lowest_price_usd, currency, usd_rub_rate, videos_json, payload_json, run_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(release_id, observed_at) DO UPDATE SET rating=excluded.rating,
      rating_count=excluded.rating_count, want_count=excluded.want_count, have_count=excluded.have_count,
      for_sale=excluded.for_sale, lowest_price_rub=excluded.lowest_price_rub,
      lowest_price_usd=excluded.lowest_price_usd, currency=excluded.currency,
      usd_rub_rate=excluded.usd_rub_rate, videos_json=excluded.videos_json,
      payload_json=excluded.payload_json, run_id=excluded.run_id`)
    .run(releaseId, observedAt, snapshot.rating ?? null, snapshot.ratingCount ?? null,
      snapshot.want ?? null, snapshot.have ?? null, snapshot.forSale ?? null,
      snapshot.lowestPrice ?? null, snapshot.priceUsd ?? null, snapshot.currency ?? 'RUB',
      snapshot.exchangeRate ?? null, JSON.stringify(snapshot.videos), JSON.stringify(snapshot), runId);
  if (snapshot.image) saveImageReference(db, releaseId, snapshot.image, null, 'primary', runId);
}

export function saveImageReference(db, releaseId, imageUrl, thumbnailUrl = null, imageType = 'primary', runId = null) {
  db.prepare(`INSERT INTO release_images (release_id, image_type, image_url, thumbnail_url, run_id)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(release_id, image_url) DO UPDATE SET
      thumbnail_url=COALESCE(excluded.thumbnail_url, release_images.thumbnail_url),
      run_id=COALESCE(excluded.run_id, release_images.run_id)`)
    .run(releaseId, imageType, imageUrl, thumbnailUrl, runId);
}

export function saveImageBlob(db, releaseId, imageUrl, mimeType, imageBuffer) {
  db.prepare(`UPDATE release_images SET mime_type=?, image_blob=?, fetched_at=?
    WHERE release_id=? AND image_url=?`).run(mimeType, imageBuffer, new Date().toISOString(), releaseId, imageUrl);
}

export function saveCurrencyRates(db, rateDate, rates, { source, fetchedAt = new Date().toISOString(), runId = null }) {
  const insert = db.prepare(`INSERT INTO currency_rates
    (rate_date, currency_code, nominal, rate_rub, source, fetched_at, run_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(rate_date, currency_code) DO UPDATE SET nominal=excluded.nominal,
      rate_rub=excluded.rate_rub, source=excluded.source, fetched_at=excluded.fetched_at, run_id=excluded.run_id`);
  db.exec('BEGIN');
  try {
    for (const rate of [{ code: 'RUB', nominal: 1, rateRub: 1 }, ...rates]) insert.run(rateDate, rate.code, rate.nominal, rate.rateRub, source, fetchedAt, runId);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export async function importExistingCache(db, root = process.cwd()) {
  const csvPath = resolve(root, 'muchizhi-wantlist.csv');
  const csv = await readFile(csvPath, 'utf8');
  const rows = parseCsv(csv);
  saveCatalog(db, rows);
  if (db.prepare('SELECT 1 FROM release_snapshots LIMIT 1').get()) return { catalogCount: rows.length, importedCount: 0 };

  const cachePath = resolve(root, 'discogs-cache.json');
  try {
    const [raw, cacheStats] = await Promise.all([readFile(cachePath, 'utf8'), stat(cachePath)]);
    const cache = JSON.parse(raw);
    const observedAt = cacheStats.mtime.toISOString();
    const items = Object.entries(cache).filter(([, data]) => data.priceUsd !== undefined);
    const runId = startRun(db, { source: 'discogs-cache.json', requestedCount: items.length, notes: 'Импорт существующего кеша; без сетевых запросов.' });
    const fx = items.find(([, data]) => data.exchangeRate)?.[1].exchangeRate;
    db.exec('BEGIN');
    try {
      for (const [id, data] of items) saveReleaseSnapshot(db, id, data, { observedAt, runId });
      db.exec('COMMIT');
      finishRun(db, runId, { status: 'complete', savedCount: items.length, errorCount: 0 });
    } catch (error) {
      db.exec('ROLLBACK');
      finishRun(db, runId, { status: 'failed', savedCount: 0, errorCount: 1, notes: error.message });
      throw error;
    }
    if (fx) saveCurrencyRates(db, observedAt.slice(0, 10), [{ code: 'USD', nominal: 1, rateRub: fx }], { source: 'existing Discogs cache', fetchedAt: observedAt, runId });
    return { catalogCount: rows.length, importedCount: items.length };
  } catch (error) {
    if (error.code === 'ENOENT') return { catalogCount: rows.length, importedCount: 0 };
    throw error;
  }
}

export function currentReleaseData(db, releaseId) {
  const row = db.prepare(`SELECT c.*, s.observed_at, s.rating, s.rating_count AS ratingCount,
    s.want_count AS want, s.have_count AS have, s.for_sale AS forSale,
    s.lowest_price_rub AS lowestPrice, s.lowest_price_usd AS priceUsd,
    s.currency, s.usd_rub_rate AS exchangeRate, s.videos_json
    FROM catalog_releases c LEFT JOIN current_release_data s ON s.release_id=c.release_id
    WHERE c.release_id=?`).get(String(releaseId));
  if (!row || row.observed_at == null) return null;
  const image = db.prepare(`SELECT image_url FROM release_images WHERE release_id=? ORDER BY image_type='primary' DESC, image_id LIMIT 1`).get(String(releaseId));
  return { ...row, image: image?.image_url || '', videos: JSON.parse(row.videos_json || '[]') };
}

export function getStoredImage(db, releaseId) {
  return db.prepare(`SELECT image_url, mime_type, image_blob FROM release_images
    WHERE release_id=? ORDER BY image_type='primary' DESC, image_id LIMIT 1`).get(String(releaseId));
}

export function getImageByUrl(db, releaseId, imageUrl) {
  return db.prepare('SELECT image_url, mime_type, image_blob FROM release_images WHERE release_id=? AND image_url=?').get(String(releaseId), imageUrl);
}

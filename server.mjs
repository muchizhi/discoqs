import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { currentReleaseData, getStoredImage, importExistingCache, openDataStore } from './data-store.mjs';

const root = process.cwd();
const db = openDataStore(root);
const apiCache = new Map();
try {
  const saved = JSON.parse(await readFile(resolve(root, 'discogs-cache.json'), 'utf8'));
  for (const [id, data] of Object.entries(saved)) {
    if (data.priceUsd !== undefined) apiCache.set(id, data);
  }
} catch {}
await importExistingCache(db, root);
function fromDatabase(id) {
  const row = currentReleaseData(db, id);
  if (!row) return null;
  return {
    image: row.image || '', rating: row.rating, ratingCount: row.ratingCount || 0,
    want: row.want ?? 0, have: row.have ?? 0, forSale: row.forSale,
    lowestPrice: row.lowestPrice, priceUsd: row.priceUsd, currency: row.currency || 'RUB',
    exchangeRate: row.exchangeRate, videos: row.videos || [],
  };
}
for (const row of db.prepare('SELECT release_id FROM current_release_data').all()) {
  const data = fromDatabase(row.release_id);
  if (data) apiCache.set(row.release_id, data);
}
const types = { '.html': 'text/html; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
let settings = {};
try { settings = JSON.parse(await readFile(resolve(root, 'store-settings.json'), 'utf8')); } catch {}
const send = (res, status, data, type = 'application/json; charset=utf-8') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(type.startsWith('application/json') ? JSON.stringify(data) : data);
};
createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/login' && req.method === 'POST') {
    return send(res, req.headers.authorization === `Bearer ${process.env.ADMIN_PASSWORD}` && process.env.ADMIN_PASSWORD ? 200 : 401, { ok: req.headers.authorization === `Bearer ${process.env.ADMIN_PASSWORD}` });
  }
  if (url.pathname === '/api/release') {
    const id = url.searchParams.get('id');
    if (!/^\d+$/.test(id ?? '')) return send(res, 400, { error: 'Invalid release id' });
    const stored = fromDatabase(id);
    if (stored) { apiCache.set(id, stored); return send(res, 200, stored); }
    if (apiCache.has(id)) return send(res, 200, apiCache.get(id));
    return send(res, 404, { error: 'Снимка нет в локальной базе. Обновите данные вручную по запросу владельца.' });
  }
  if (url.pathname === '/api/image') {
    const id = url.searchParams.get('id');
    let storedImage = getStoredImage(db, id);
    if (!storedImage?.image_url) return send(res, 404, 'Image unavailable', 'text/plain');
    if (storedImage?.image_blob) {
      res.writeHead(200, { 'Content-Type': storedImage.mime_type || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      return res.end(storedImage.image_blob);
    }
    return send(res, 404, 'Image is not cached yet. Run the manual image cache.', 'text/plain');
  }
  if (url.pathname === '/api/data-summary') {
    const counts = {
      catalog: db.prepare('SELECT COUNT(*) AS n FROM catalog_releases').get().n,
      releases: db.prepare('SELECT COUNT(DISTINCT release_id) AS n FROM release_snapshots').get().n,
      snapshots: db.prepare('SELECT COUNT(*) AS n FROM release_snapshots').get().n,
      images: db.prepare('SELECT COUNT(*) AS n FROM release_images').get().n,
      cachedImages: db.prepare('SELECT COUNT(*) AS n FROM release_images WHERE image_blob IS NOT NULL').get().n,
      rates: db.prepare('SELECT COUNT(*) AS n FROM currency_rates').get().n,
      lastRun: db.prepare('SELECT * FROM refresh_runs ORDER BY run_id DESC LIMIT 1').get() || null,
      latestRates: db.prepare('SELECT rate_date AS date, currency_code AS currency, rate_rub AS rubleRate, source FROM currency_rates ORDER BY rate_date DESC, currency_code').all(),
    };
    return send(res, 200, counts);
  }
  if (url.pathname === '/api/settings' && req.method === 'GET') return send(res, 200, settings);
  if (url.pathname === '/api/settings' && req.method === 'POST') {
    const authorization = req.headers.authorization || '';
    if (!process.env.ADMIN_PASSWORD || authorization !== `Bearer ${process.env.ADMIN_PASSWORD}`) return send(res, 401, { error: 'Неверный пароль администратора.' });
    let body = '';
    for await (const chunk of req) body += chunk;
    try { settings = JSON.parse(body); await writeFile(resolve(root, 'store-settings.json'), JSON.stringify(settings, null, 2)); return send(res, 200, { ok: true }); }
    catch { return send(res, 400, { error: 'Некорректные данные.' }); }
  }
  if (/\/(?:store-data\.sqlite|discogs-cache\.json|store-settings\.json|(?:refresh|cache-images|data-store)\.(?:mjs|ps1))$/.test(url.pathname)) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  const file = resolve(root, '.' + decodeURIComponent(url.pathname));
  if (!file.startsWith(root + sep) && file !== root) return send(res, 403, 'Forbidden', 'text/plain');
  try {
    const path = file === root ? resolve(root, 'index.html') : file;
    const data = await readFile(path);
    send(res, 200, data, types[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream');
  } catch { send(res, 404, 'Not found', 'text/plain; charset=utf-8'); }
}).listen(8765, '127.0.0.1', () => console.log('Локальный магазин: http://localhost:8765/'));

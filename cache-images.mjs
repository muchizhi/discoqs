import { finishRun, openDataStore, saveImageBlob, startRun } from './data-store.mjs';

const db = openDataStore(process.cwd());
const images = db.prepare(`SELECT release_id, image_url, thumbnail_url
  FROM release_images WHERE image_blob IS NULL AND image_type='primary' ORDER BY release_id`).all();
const runId = startRun(db, { source: 'Discogs image CDN', requestedCount: images.length, notes: 'Ручное заполнение локального кеша обложек.' });
let cursor = 0;
let savedCount = 0;
let errorCount = 0;
const concurrency = 4;

async function worker() {
  while (true) {
    const index = cursor++;
    if (index >= images.length) return;
    const row = images[index];
    try {
      const response = await fetch(row.thumbnail_url || row.image_url, {
        headers: { 'User-Agent': 'GlubinaVinylStore/1.0', Referer: 'https://www.discogs.com/' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = Buffer.from(await response.arrayBuffer());
      saveImageBlob(db, row.release_id, row.image_url, response.headers.get('content-type') || 'image/jpeg', body);
      savedCount++;
    } catch (error) {
      errorCount++;
      console.error(`Обложка ${row.release_id}: ${error.message}`);
    }
    if ((index + 1) % 10 === 0 || index + 1 === images.length) {
      console.log(`Обложки ${index + 1}/${images.length}; сохранено ${savedCount}, ошибок ${errorCount}.`);
    }
  }
}

try {
  await Promise.all(Array.from({ length: Math.min(concurrency, images.length) }, worker));
  finishRun(db, runId, { status: errorCount ? 'partial' : 'complete', savedCount, errorCount });
  console.log(`Кеш обложек завершён: ${savedCount} из ${images.length}.`);
  if (errorCount) process.exitCode = 1;
} catch (error) {
  finishRun(db, runId, { status: 'failed', savedCount, errorCount: Math.max(errorCount, 1), notes: error.message });
  console.error(error.message);
  process.exitCode = 1;
} finally {
  db.close();
}

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseCsv } from './data-store.mjs';

const root = process.cwd();
const out = resolve(root, 'docs');
await mkdir(resolve(out, 'images'), { recursive: true });
const catalog = parseCsv(await readFile(resolve(root, 'muchizhi-wantlist.csv'), 'utf8'))
  .filter(p => (p.Format || '').toLowerCase().includes('vinyl'))
  .map(({ReleaseId, Artist, Title, Year, Label, Format, URL}) => ({ReleaseId, Artist, Title, Year, Label, Format, URL}));
const db = new DatabaseSync(resolve(root, 'store-data.sqlite'), { readOnly: true });
const images = db.prepare('SELECT release_id, mime_type, image_blob FROM release_images WHERE image_blob IS NOT NULL').all();
for (const image of images) {
  const ext = image.mime_type === 'image/png' ? 'png' : 'jpg';
  await writeFile(resolve(out, 'images', `${image.release_id}.${ext}`), image.image_blob);
}
const data = {};
for (const row of db.prepare(`SELECT c.release_id AS id, s.rating, s.rating_count AS ratingCount,
 s.want_count AS want, s.have_count AS have, s.for_sale AS forSale,
 s.lowest_price_rub AS lowestPrice, s.lowest_price_usd AS priceUsd,
 s.currency, s.usd_rub_rate AS exchangeRate, s.videos_json AS videos
 FROM catalog_releases c JOIN current_release_data s ON s.release_id=c.release_id`).all()) {
  const image = images.find(x => x.release_id === row.id);
  data[row.id] = {...row, videos: JSON.parse(row.videos), image: image ? `./images/${row.id}.${image.mime_type === 'image/png' ? 'png' : 'jpg'}` : ''};
}
await writeFile(resolve(out, 'catalog.json'), JSON.stringify({catalog, data}));
await copyFile(resolve(root, 'index.html'), resolve(out, 'index.html'));
await writeFile(resolve(out, '.nojekyll'), '');
db.close();
console.log(`Built Pages catalog: ${catalog.length} releases, ${images.length} cached images, ${Object.keys(data).length} metadata records.`);

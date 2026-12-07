import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  finishRun, importExistingCache, openDataStore, parseCsv, saveCurrencyRates,
  saveImageBlob, saveImageReference, saveReleaseSnapshot, startRun,
} from './data-store.mjs';

const root = process.cwd();
const token = process.env.DISCOGS_TOKEN;
if (!token) {
  console.error('Нет токена Discogs. Запустите refresh-data.ps1 и введите токен в скрытом поле.');
  process.exit(2);
}

const limitArg = process.argv.find(arg => arg.startsWith('--limit='));
const limit = limitArg ? Math.max(0, Number(limitArg.slice('--limit='.length)) || 0) : 0;
const db = openDataStore(root);
const { catalogCount } = await importExistingCache(db, root);
const csv = await readFile(resolve(root, 'muchizhi-wantlist.csv'), 'utf8');
const ids = [...new Set(parseCsv(csv)
  .filter(row => row.Format.toLowerCase().includes('vinyl'))
  .map(row => row.ReleaseId))];
const selectedIds = limit ? ids.slice(0, limit) : ids;
const runId = startRun(db, { source: 'Discogs API + CBR', requestedCount: selectedIds.length, notes: 'Ручное полное обновление по запросу владельца.' });
let savedCount = 0;
let errorCount = 0;
let imageErrorCount = 0;
let lastRequestAt = 0;
const tokenHeaders = { Authorization: `Discogs token=${token}`, 'User-Agent': 'GlubinaVinylStore/1.0' };

async function pacedFetch(url) {
  const wait = Math.max(0, 1100 - (Date.now() - lastRequestAt));
  if (wait) await new Promise(resolve => setTimeout(resolve, wait));
  lastRequestAt = Date.now();
  return fetch(url, { headers: tokenHeaders });
}

function parseCbrRates(xml) {
  const dateText = xml.match(/<ValCurs[^>]*Date="([^"]+)"/)?.[1];
  const dateParts = dateText?.split('.');
  const rateDate = dateParts?.length === 3 ? `${dateParts[2]}-${dateParts[1]}-${dateParts[0]}` : new Date().toISOString().slice(0, 10);
  const rates = [...xml.matchAll(/<Valute\b[^>]*>([\s\S]*?)<\/Valute>/g)].map(([, block]) => {
    const code = block.match(/<CharCode>([^<]+)<\/CharCode>/)?.[1];
    const nominal = Number((block.match(/<Nominal>([^<]+)<\/Nominal>/)?.[1] || '1').replace(',', '.'));
    const value = Number((block.match(/<Value>([^<]+)<\/Value>/)?.[1] || '').replace(',', '.'));
    return code && nominal && value ? { code, nominal, rateRub: value / nominal } : null;
  }).filter(Boolean);
  return { rateDate, rates };
}

function extractReleaseData(release, stats, usdRub) {
  const lowestUsd = stats.lowest_price?.value ?? null;
  const primary = release.images?.find(image => image.type === 'primary') || release.images?.[0];
  return {
    image: primary?.uri || release.thumb || '',
    rating: release.community?.rating?.average ?? null,
    ratingCount: release.community?.rating?.count ?? 0,
    want: release.community?.want ?? 0,
    have: release.community?.have ?? 0,
    lowestPrice: lowestUsd !== null && usdRub ? Math.round(lowestUsd * usdRub) : null,
    priceUsd: lowestUsd,
    currency: 'RUB',
    exchangeRate: usdRub,
    forSale: stats.num_for_sale ?? release.num_for_sale ?? null,
    videos: (release.videos || []).filter(video => /youtube\.com|youtu\.be/.test(video.uri || '')).slice(0, 4),
  };
}

try {
  console.log(`В каталоге ${catalogCount} записей; обновляю ${selectedIds.length} виниловых релизов.`);
  const cbrResponse = await fetch('https://www.cbr.ru/scripts/XML_daily.asp', { headers: { 'User-Agent': 'GlubinaVinylStore/1.0' } });
  if (!cbrResponse.ok) throw new Error(`Курс ЦБ: HTTP ${cbrResponse.status}`);
  const cbr = parseCbrRates(await cbrResponse.text());
  const usdRub = cbr.rates.find(rate => rate.code === 'USD')?.rateRub;
  if (!usdRub) throw new Error('В ответе ЦБ не найден курс USD.');
  saveCurrencyRates(db, cbr.rateDate, cbr.rates, { source: 'Банк России: XML_daily.asp', runId });

  for (let index = 0; index < selectedIds.length; index++) {
    const id = selectedIds[index];
    try {
      const releaseResponse = await pacedFetch(`https://api.discogs.com/releases/${id}?curr_abbr=RUB`);
      if (releaseResponse.status === 401) throw new Error('Discogs отклонил токен (HTTP 401). Обновление остановлено.');
      if (!releaseResponse.ok) throw new Error(`Релиз ${id}: HTTP ${releaseResponse.status}`);
      const release = await releaseResponse.json();
      const statsResponse = await pacedFetch(`https://api.discogs.com/marketplace/stats/${id}?curr_abbr=USD`);
      if (statsResponse.status === 401) throw new Error('Discogs отклонил токен на запросе рыночной статистики (HTTP 401).');
      const stats = statsResponse.ok ? await statsResponse.json() : {};
      const data = extractReleaseData(release, stats, usdRub);
      saveReleaseSnapshot(db, id, data, { runId });
      const releaseImages = (release.images || []).slice(0, 8);
      for (const image of releaseImages) {
        if (image.uri) saveImageReference(db, id, image.uri, image.uri150 || null, image.type || 'secondary', runId);
      }
      const primary = releaseImages.find(image => image.type === 'primary') || releaseImages[0];
      if (primary?.uri) {
        try {
          const imageResponse = await fetch(primary.uri150 || primary.uri, { headers: { 'User-Agent': 'GlubinaVinylStore/1.0', Referer: 'https://www.discogs.com/' } });
          if (!imageResponse.ok) throw new Error(`HTTP ${imageResponse.status}`);
          saveImageBlob(db, id, primary.uri, imageResponse.headers.get('content-type') || 'image/jpeg', Buffer.from(await imageResponse.arrayBuffer()));
        } catch (error) {
          imageErrorCount++;
          console.error(`Обложка ${id}: ${error.message}`);
        }
      }
      savedCount++;
    } catch (error) {
      errorCount++;
      console.error(error.message);
      if (/401/.test(error.message)) throw error;
    }
    if ((index + 1) % 10 === 0 || index + 1 === selectedIds.length) {
      console.log(`Готово ${index + 1}/${selectedIds.length}; данные ${savedCount}, ошибок API ${errorCount}, обложек ${imageErrorCount}.`);
    }
  }

  const latest = db.prepare(`SELECT release_id, image_url, rating, rating_count AS ratingCount,
    want_count AS want, have_count AS have, for_sale AS forSale,
    lowest_price_rub AS lowestPrice, lowest_price_usd AS priceUsd,
    currency, usd_rub_rate AS exchangeRate, videos_json
    FROM current_release_data s LEFT JOIN release_images i USING (release_id)
    GROUP BY release_id`).all();
  const cache = Object.fromEntries(latest.map(row => [row.release_id, {
    image: row.image_url || '', rating: row.rating, ratingCount: row.ratingCount,
    want: row.want, have: row.have, forSale: row.forSale, lowestPrice: row.lowestPrice,
    priceUsd: row.priceUsd, currency: row.currency, exchangeRate: row.exchangeRate,
    videos: JSON.parse(row.videos_json || '[]'),
  }]));
  await writeFile(resolve(root, 'discogs-cache.json'), JSON.stringify(cache, null, 2));
  finishRun(db, runId, { status: errorCount || imageErrorCount ? 'partial' : 'complete', savedCount: savedCount, errorCount: errorCount + imageErrorCount });
  console.log(`Обновление завершено. База: store-data.sqlite; курс USD/RUB: ${usdRub}; дата курса: ${cbr.rateDate}.`);
} catch (error) {
  finishRun(db, runId, { status: 'failed', savedCount, errorCount: Math.max(errorCount + imageErrorCount, 1), notes: error.message });
  console.error(`Обновление остановлено: ${error.message}`);
  process.exitCode = 1;
} finally {
  db.close();
}

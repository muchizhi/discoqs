import { finishRun, openDataStore, saveCurrencyRates, startRun } from './data-store.mjs';

const db = openDataStore(process.cwd());
const runId = startRun(db, { source: 'Банк России: XML_daily.asp', notes: 'Ручное обновление валютных курсов.' });
try {
  const response = await fetch('https://www.cbr.ru/scripts/XML_daily.asp', { headers: { 'User-Agent': 'GlubinaVinylStore/1.0' } });
  if (!response.ok) throw new Error(`Банк России: HTTP ${response.status}`);
  const xml = await response.text();
  const dateText = xml.match(/<ValCurs[^>]*Date="([^"]+)"/)?.[1];
  const [day, month, year] = (dateText || '').split('.');
  const rateDate = day && month && year ? `${year}-${month}-${day}` : new Date().toISOString().slice(0, 10);
  const rates = [...xml.matchAll(/<Valute\b[^>]*>([\s\S]*?)<\/Valute>/g)].map(([, block]) => {
    const code = block.match(/<CharCode>([^<]+)<\/CharCode>/)?.[1];
    const nominal = Number((block.match(/<Nominal>([^<]+)<\/Nominal>/)?.[1] || '1').replace(',', '.'));
    const value = Number((block.match(/<Value>([^<]+)<\/Value>/)?.[1] || '').replace(',', '.'));
    return code && nominal && value ? { code, nominal, rateRub: value / nominal } : null;
  }).filter(Boolean);
  if (!rates.length) throw new Error('В ответе ЦБ не найдены валюты.');
  saveCurrencyRates(db, rateDate, rates, { source: 'Банк России: XML_daily.asp', runId });
  finishRun(db, runId, { status: 'complete', savedCount: rates.length + 1, errorCount: 0 });
  console.log(`Сохранено ${rates.length} валют и RUB/RUB = 1; дата курса: ${rateDate}.`);
} catch (error) {
  finishRun(db, runId, { status: 'failed', savedCount: 0, errorCount: 1, notes: error.message });
  console.error(error.message);
  process.exitCode = 1;
} finally {
  db.close();
}

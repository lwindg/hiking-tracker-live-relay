// Rain map relay, rain-map-v1 §2: where CWA's four quantitative precipitation maps are and when they were sent. The
// images themselves are public, so the phone downloads them directly and they never pass through the Worker.
import { REVALIDATE_SECONDS, RETRY_SECONDS } from './weather.js';

export const RAIN_MAP_DATASETS = ['F-C0035-015', 'F-C0035-017', 'F-C0035-023', 'F-C0035-024'];

const SOURCE_URL = (base, key, dataset) => `${base}/fileapi/v1/opendataapi/${dataset}?Authorization=${encodeURIComponent(key)}&format=JSON`;

// One map from a CWA answer; a missing field or an image that is not https makes the whole answer unusable.
export const mapOf = (dataset, text) => {
  const file = JSON.parse(text).cwaopendata;
  const sent = file?.Sent;
  const url = file?.Dataset?.Resource?.ProductURL;
  if (typeof sent !== 'string' || typeof url !== 'string' || !url.startsWith('https://')) throw new Error('unusable rain map');
  return { dataset, sent, url };
};

const download = async ({ key, base, fetchSource }) => {
  const maps = await Promise.all(RAIN_MAP_DATASETS.map(async (dataset) => {
    const response = await fetchSource(SOURCE_URL(base, key, dataset), {});
    if (response.status !== 200) throw new Error(`CWA ${response.status}`);
    return mapOf(dataset, await response.text());
  }));
  return JSON.stringify({ maps });
};

// 501 without a key; 502 when CWA never gave a usable answer. Any failure keeps the last answer and retries in five
// minutes, also before the first usable answer, so a CWA outage costs four requests per five minutes, not per phone.
export const serveRainMap = async (context) => {
  if (!context.key) return { status: 501 };
  const kept = await context.store.kept();
  const answer = kept !== null && kept.body !== '' ? { status: 200, body: kept.body } : { status: 502 };
  if (kept !== null && context.now - kept.checkedAt < REVALIDATE_SECONDS) return answer;
  const body = await download(context).catch(() => null);
  if (body !== null) {
    await context.store.replace(body, context.now);
    return { status: 200, body };
  }
  await context.store.failed(context.now - REVALIDATE_SECONDS + RETRY_SECONDS);
  return answer;
};

// D1 table from migrations/0003_rain_map.sql: one row; an empty body means only failures so far.
export const d1RainMapStore = (db) => ({
  kept: async () => {
    const row = await db.prepare('SELECT body, checked_at FROM rain_map WHERE id = 1').first();
    return row === null ? null : { body: row.body, checkedAt: row.checked_at };
  },
  failed: (at) => db.prepare(`INSERT INTO rain_map (id, body, checked_at) VALUES (1, '', ?)
    ON CONFLICT (id) DO UPDATE SET checked_at = excluded.checked_at`).bind(at).run(),
  replace: (body, at) => db.prepare(`INSERT INTO rain_map (id, body, checked_at) VALUES (1, ?, ?)
    ON CONFLICT (id) DO UPDATE SET body = excluded.body, checked_at = excluded.checked_at`).bind(body, at).run(),
});

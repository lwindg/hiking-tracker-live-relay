// Trip plan weather relay, weather-relay-v1. Slices the CWA F-B0053-033 file into one envelope per point without
// parsing the whole file: a full JSON.parse costs more CPU than the free plan allows (spike S1).

export const POINT_ID = /^D\d{3}$/;

const objectEnd = (text, start) => {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inString && c === '\\') i += 1;
    else if (inString) inString = c !== '"';
    else if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}' && depth === 1) return i + 1;
    else if (c === '}') depth -= 1;
  }
  return -1;
};

const stringField = (text, name, from = 0) => {
  const match = new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`).exec(from === 0 ? text : text.slice(from));
  return match === null ? null : match[1];
};

// Every Location object as [pointId, text]; each one ends where the next begins, the last at its closing brace.
export const slicePoints = (text) => {
  const listAt = text.search(/"Location"\s*:\s*\[/);
  if (listAt < 0) return null;
  const starts = [];
  for (let at = text.indexOf('{', listAt); at >= 0;) {
    starts.push(at);
    const next = text.indexOf('"LocationName"', text.indexOf('"LocationName"', at) + 1);
    at = next < 0 ? -1 : text.lastIndexOf('{', next);
  }
  return starts.map((start, i) => {
    const end = i + 1 < starts.length ? text.lastIndexOf('}', starts[i + 1]) + 1 : objectEnd(text, start);
    const location = text.slice(start, end);
    const id = /"ParameterName"\s*:\s*"id"\s*,\s*"ParameterValue"\s*:\s*"([^"]+)"/.exec(location);
    return [id === null ? null : id[1], location];
  }).filter(([id]) => id !== null);
};

export const issueOf = (text) => ({ issueTime: stringField(text, 'IssueTime'), update: stringField(text, 'Update') });

// The same envelope as the CWA file with exactly one Location (weather-relay-v1 §2).
export const envelope = (issue, location) =>
  `{"cwaopendata":{"Dataset":{"DatasetInfo":{"IssueTime":${JSON.stringify(issue.issueTime)},"Update":${JSON.stringify(issue.update)}},` +
  `"Locations":{"Location":[${location}]}}}}`;

export const WEATHER_DATASET = 'F-B0053-033';
// The relay asks CWA at most this often; an unchanged file answers 304 with no body (spike S1).
export const REVALIDATE_SECONDS = 3600;
// After a failed check the next one waits this long instead of the full hour.
export const RETRY_SECONDS = 300;

const SOURCE_URL = (base, key) => `${base}/fileapi/v1/opendataapi/${WEATHER_DATASET}?Authorization=${encodeURIComponent(key)}&format=JSON`;

// A 304 or a new file sliced once into every point counts as a successful check.
const download = async ({ key, base, store, fetchSource, now }, source) => {
  const response = await fetchSource(SOURCE_URL(base, key), source === null ? {} : { 'if-none-match': source.etag });
  if (response.status === 304 && source !== null) {
    await store.checked(source.etag, now);
    return true;
  }
  if (response.status !== 200) return false;
  const text = await response.text();
  const points = slicePoints(text);
  const issue = issueOf(text);
  if (points === null || points.length === 0 || issue.issueTime === null) return false;
  const etag = response.headers.get('etag') ?? issue.issueTime;
  await store.replace(etag, now, points.map(([id, location]) => [id, envelope(issue, location)]));
  return true;
};

// Any failure (an error status, a thrown fetch, an unusable body) keeps the last points and retries in five minutes.
const refresh = async (context, source) => {
  const done = await download(context, source).catch(() => false);
  if (!done && source !== null) await context.store.checked(source.etag, context.now - REVALIDATE_SECONDS + RETRY_SECONDS);
  return done;
};

// weather-relay-v1 §2: 400 bad id, 501 without a key, 502 when CWA never answered, 404 for an unknown point.
export const serveWeather = async (context, pointId) => {
  if (!context.key) return { status: 501 };
  if (!POINT_ID.test(pointId)) return { status: 400 };
  const source = await context.store.source();
  const fresh = source !== null && context.now - source.checkedAt < REVALIDATE_SECONDS;
  const refreshed = fresh || await refresh(context, source).catch(() => false);
  if (!refreshed && source === null) return { status: 502 };
  const body = await context.store.point(pointId);
  return body === null ? { status: 404 } : { status: 200, body };
};

// D1 tables from migrations/0002_weather.sql.
export const d1WeatherStore = (db) => ({
  source: async () => {
    const row = await db.prepare('SELECT etag, checked_at FROM weather_source WHERE dataset = ?').bind(WEATHER_DATASET).first();
    return row === null ? null : { etag: row.etag, checkedAt: row.checked_at };
  },
  checked: (etag, at) => db.prepare('UPDATE weather_source SET checked_at = ? WHERE dataset = ? AND etag = ?').bind(at, WEATHER_DATASET, etag).run(),
  point: async (pointId) => {
    const row = await db.prepare('SELECT body FROM weather_points WHERE point_id = ?').bind(pointId).first();
    return row === null ? null : row.body;
  },
  replace: async (etag, at, points) => {
    const upsert = db.prepare(`INSERT INTO weather_points (point_id, etag, body) VALUES (?, ?, ?)
      ON CONFLICT (point_id) DO UPDATE SET etag = excluded.etag, body = excluded.body`);
    for (let i = 0; i < points.length; i += 25) {
      await db.batch(points.slice(i, i + 25).map(([id, body]) => upsert.bind(id, etag, body)));
    }
    await db.prepare(`INSERT INTO weather_source (dataset, etag, checked_at) VALUES (?, ?, ?)
      ON CONFLICT (dataset) DO UPDATE SET etag = excluded.etag, checked_at = excluded.checked_at`).bind(WEATHER_DATASET, etag, at).run();
  },
});

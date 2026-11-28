// Trip plan weather relay, weather-relay-v1 and weather-relay-township. Slices a CWA file into one envelope per location
// without parsing the whole file: a full JSON.parse costs more CPU than the free plan allows (spike S1).

export const POINT_ID = /^D\d{3}$/;
export const TOWNSHIP_CODE = /^\d{8}$/;

// weather-relay-township §2: the one-week township forecast of each county, by the code's first five digits.
export const COUNTY_DATASETS = {
  10002: 'F-D0047-003', 68000: 'F-D0047-007', 10004: 'F-D0047-011', 10005: 'F-D0047-015', 10007: 'F-D0047-019',
  10008: 'F-D0047-023', 10009: 'F-D0047-027', 10010: 'F-D0047-031', 10013: 'F-D0047-035', 10014: 'F-D0047-039',
  10015: 'F-D0047-043', 10016: 'F-D0047-047', 10017: 'F-D0047-051', 10018: 'F-D0047-055', 10020: 'F-D0047-059',
  63000: 'F-D0047-063', 64000: 'F-D0047-067', 65000: 'F-D0047-071', 66000: 'F-D0047-075', 67000: 'F-D0047-079',
  '09007': 'F-D0047-083', '09020': 'F-D0047-087',
};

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

// Every Location object as [id, text]; each one ends where the next begins, the last at its closing brace.
const sliceLocations = (idOf) => (text) => {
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
    return [idOf(location), location];
  }).filter(([id]) => id !== null);
};

const firstGroup = (pattern) => (location) => {
  const match = pattern.exec(location);
  return match === null ? null : match[1];
};

// A mountain point's id is its "id" parameter; a township's is its 8-digit Geocode.
export const slicePoints = sliceLocations(firstGroup(/"ParameterName"\s*:\s*"id"\s*,\s*"ParameterValue"\s*:\s*"([^"]+)"/));
export const sliceTownships = sliceLocations(firstGroup(/"Geocode"\s*:\s*"(\d{8})"/));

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

const SOURCE_URL = (base, key, dataset) => `${base}/fileapi/v1/opendataapi/${dataset}?Authorization=${encodeURIComponent(key)}&format=JSON`;

// A 304 or a new file sliced once into every location counts as a successful check.
const download = async ({ key, base, store, fetchSource, now }, { dataset, slice }, source) => {
  const response = await fetchSource(SOURCE_URL(base, key, dataset), source === null ? {} : { 'if-none-match': source.etag });
  if (response.status === 304 && source !== null) {
    await store.checked(dataset, source.etag, now);
    return true;
  }
  if (response.status !== 200) return false;
  const text = await response.text();
  const locations = slice(text);
  const issue = issueOf(text);
  if (locations === null || locations.length === 0 || issue.issueTime === null) return false;
  const etag = response.headers.get('etag') ?? issue.issueTime;
  await store.replace(dataset, etag, now, locations.map(([id, location]) => [id, envelope(issue, location)]));
  return true;
};

// Any failure (an error status, a thrown fetch, an unusable body) keeps the last locations and retries in five minutes.
const refresh = async (context, file, source) => {
  const done = await download(context, file, source).catch(() => false);
  if (!done && source !== null) await context.store.checked(file.dataset, source.etag, context.now - REVALIDATE_SECONDS + RETRY_SECONDS);
  return done;
};

// One location of one file: 502 when CWA never answered for that file, 404 when the stored file lacks the id.
const serveLocation = async (context, file, id) => {
  const source = await context.store.source(file.dataset);
  const fresh = source !== null && context.now - source.checkedAt < REVALIDATE_SECONDS;
  const refreshed = fresh || await refresh(context, file, source).catch(() => false);
  if (!refreshed && source === null) return { status: 502 };
  const body = await context.store.point(id);
  return body === null ? { status: 404 } : { status: 200, body };
};

// weather-relay-v1 §2: 400 bad id, 501 without a key, 502 when CWA never answered, 404 for an unknown point.
export const serveWeather = async (context, pointId) => {
  if (!context.key) return { status: 501 };
  if (!POINT_ID.test(pointId)) return { status: 400 };
  return serveLocation(context, { dataset: WEATHER_DATASET, slice: slicePoints }, pointId);
};

// weather-relay-township §1: the same answers, plus 404 for a county that is not one of the 22.
export const serveTownshipWeather = async (context, code) => {
  if (!context.key) return { status: 501 };
  if (!TOWNSHIP_CODE.test(code)) return { status: 400 };
  const dataset = COUNTY_DATASETS[code.slice(0, 5)];
  if (dataset === undefined) return { status: 404 };
  return serveLocation(context, { dataset, slice: sliceTownships }, code);
};

// D1 tables from migrations/0002_weather.sql.
// Both routes share them: a township's 8-digit code never collides with a D### point id (weather-relay-township §3).
export const d1WeatherStore = (db) => ({
  source: async (dataset) => {
    const row = await db.prepare('SELECT etag, checked_at FROM weather_source WHERE dataset = ?').bind(dataset).first();
    return row === null ? null : { etag: row.etag, checkedAt: row.checked_at };
  },
  checked: (dataset, etag, at) => db.prepare('UPDATE weather_source SET checked_at = ? WHERE dataset = ? AND etag = ?').bind(at, dataset, etag).run(),
  point: async (pointId) => {
    const row = await db.prepare('SELECT body FROM weather_points WHERE point_id = ?').bind(pointId).first();
    return row === null ? null : row.body;
  },
  replace: async (dataset, etag, at, points) => {
    const upsert = db.prepare(`INSERT INTO weather_points (point_id, etag, body) VALUES (?, ?, ?)
      ON CONFLICT (point_id) DO UPDATE SET etag = excluded.etag, body = excluded.body`);
    for (let i = 0; i < points.length; i += 25) {
      await db.batch(points.slice(i, i + 25).map(([id, body]) => upsert.bind(id, etag, body)));
    }
    await db.prepare(`INSERT INTO weather_source (dataset, etag, checked_at) VALUES (?, ?, ?)
      ON CONFLICT (dataset) DO UPDATE SET etag = excluded.etag, checked_at = excluded.checked_at`).bind(dataset, etag, at).run();
  },
});

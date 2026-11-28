// weather-relay-v1 against an in-memory store and a fake CWA. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COUNTY_DATASETS, REVALIDATE_SECONDS, RETRY_SECONDS, serveTownshipWeather, serveWeather, slicePoints, sliceTownships } from '../src/weather.js';

const sample = readFileSync(fileURLToPath(new URL('../../conformance/fixtures/cwa-F-B0053-033-sample.json', import.meta.url)), 'utf8');

const townshipSample = readFileSync(fileURLToPath(new URL('../../conformance/fixtures/cwa-F-D0047-011-sample.json', import.meta.url)), 'utf8');
const townshipDatasets = JSON.parse(readFileSync(fileURLToPath(new URL('../../conformance/fixtures/cwa-township-datasets.json', import.meta.url)), 'utf8'));

// One source row per dataset, like weather_source; `state.source` is the mountain file's.
const memoryStore = () => {
  const sources = new Map();
  const state = { sources, points: new Map(), replaced: 0, get source() { return sources.get('F-B0053-033') ?? null; } };
  return {
    state,
    source: async (dataset) => sources.get(dataset) ?? null,
    checked: async (dataset, etag, at) => { if (sources.get(dataset)?.etag === etag) sources.set(dataset, { etag, checkedAt: at }); },
    point: async (id) => state.points.get(id) ?? null,
    replace: async (dataset, etag, at, points) => {
      state.replaced += 1;
      points.forEach(([id, body]) => state.points.set(id, body));
      sources.set(dataset, { etag, checkedAt: at });
    },
  };
};

const fakeCwa = (answers) => {
  const calls = [];
  const fetchSource = async (url, headers) => {
    calls.push({ url, headers });
    const answer = answers.shift() ?? { status: 500 };
    if (answer.throws) throw new TypeError('fetch failed');
    return { status: answer.status, headers: new Headers(answer.etag ? { etag: answer.etag } : {}), text: async () => answer.body ?? '' };
  };
  return { calls, fetchSource };
};

const context = (store, cwa, now, key = 'test-key') => ({ key, base: 'https://cwa.example', store, fetchSource: cwa.fetchSource, now });

test('a point comes back as the CWA envelope with only that location', async () => {
  const store = memoryStore();
  const cwa = fakeCwa([{ status: 200, etag: '"a"', body: sample }]);
  const result = await serveWeather(context(store, cwa, 1000), 'D003');
  assert.equal(result.status, 200);
  const dataset = JSON.parse(result.body).cwaopendata.Dataset;
  assert.equal(dataset.DatasetInfo.IssueTime, '2026-11-27T05:00:00+08:00');
  assert.deepEqual(dataset.Locations.Location.map((l) => l.LocationName), ['南湖大山']);
  assert.deepEqual(dataset.Locations.Location[0], JSON.parse(sample).cwaopendata.Dataset.Locations.Location[0]);
  assert.equal(cwa.calls[0].url, 'https://cwa.example/fileapi/v1/opendataapi/F-B0053-033?Authorization=test-key&format=JSON');
  assert.deepEqual([...store.state.points.keys()], ['D003', 'D013', 'D015', 'D055', 'D058', 'D078', 'D080'], 'one download fills every point');
});

test('within an hour no request reaches CWA', async () => {
  const store = memoryStore();
  const cwa = fakeCwa([{ status: 200, etag: '"a"', body: sample }]);
  await serveWeather(context(store, cwa, 1000), 'D003');
  const again = await serveWeather(context(store, cwa, 1000 + REVALIDATE_SECONDS - 1), 'D080');
  assert.equal(again.status, 200);
  assert.equal(cwa.calls.length, 1);
});

test('after an hour the check sends the ETag and an unchanged file is not sliced again', async () => {
  const store = memoryStore();
  const cwa = fakeCwa([{ status: 200, etag: '"a"', body: sample }, { status: 304 }]);
  await serveWeather(context(store, cwa, 1000), 'D003');
  const later = 1000 + REVALIDATE_SECONDS;
  assert.equal((await serveWeather(context(store, cwa, later), 'D003')).status, 200);
  assert.deepEqual(cwa.calls[1].headers, { 'if-none-match': '"a"' });
  assert.deepEqual([store.state.replaced, store.state.source], [1, { etag: '"a"', checkedAt: later }]);
});

test('a new file replaces the points', async () => {
  const store = memoryStore();
  const newer = sample.replace('2026-11-27T05:00:00+08:00', '2026-11-27T11:00:00+08:00');
  const cwa = fakeCwa([{ status: 200, etag: '"a"', body: sample }, { status: 200, etag: '"b"', body: newer }]);
  await serveWeather(context(store, cwa, 1000), 'D003');
  const result = await serveWeather(context(store, cwa, 1000 + REVALIDATE_SECONDS), 'D003');
  assert.equal(JSON.parse(result.body).cwaopendata.Dataset.DatasetInfo.IssueTime, '2026-11-27T11:00:00+08:00');
  assert.equal(store.state.source.etag, '"b"');
});

test('when CWA fails the last points stay and the next check comes five minutes later', async () => {
  const store = memoryStore();
  const cwa = fakeCwa([{ status: 200, etag: '"a"', body: sample }, { status: 503 }, { status: 304 }]);
  await serveWeather(context(store, cwa, 1000), 'D003');
  const failedAt = 1000 + REVALIDATE_SECONDS;
  assert.equal((await serveWeather(context(store, cwa, failedAt), 'D003')).status, 200);
  await serveWeather(context(store, cwa, failedAt + RETRY_SECONDS - 1), 'D003');
  assert.equal(cwa.calls.length, 2, 'no retry before five minutes');
  await serveWeather(context(store, cwa, failedAt + RETRY_SECONDS), 'D003');
  assert.equal(cwa.calls.length, 3);
});

for (const [failure, answer] of [
  ['a network error', { throws: true }],
  ['an empty body', { status: 200, etag: '"b"', body: '' }],
  ['a file without points', { status: 200, etag: '"b"', body: '{"cwaopendata":{}}' }],
]) {
  test(`after ${failure} the next check also waits five minutes`, async () => {
    const store = memoryStore();
    const cwa = fakeCwa([{ status: 200, etag: '"a"', body: sample }, answer, { status: 304 }]);
    await serveWeather(context(store, cwa, 1000), 'D003');
    const failedAt = 1000 + REVALIDATE_SECONDS;
    assert.equal((await serveWeather(context(store, cwa, failedAt), 'D003')).status, 200);
    await serveWeather(context(store, cwa, failedAt + RETRY_SECONDS - 1), 'D003');
    assert.equal(cwa.calls.length, 2, 'no retry before five minutes');
    await serveWeather(context(store, cwa, failedAt + RETRY_SECONDS), 'D003');
    assert.equal(cwa.calls.length, 3);
  });
}

test('refusals: no key, a bad id, CWA never answered, an unknown point', async () => {
  assert.equal((await serveWeather(context(memoryStore(), fakeCwa([]), 1000, ''), 'D003')).status, 501);
  assert.equal((await serveWeather(context(memoryStore(), fakeCwa([]), 1000), 'd003')).status, 400);
  assert.equal((await serveWeather(context(memoryStore(), fakeCwa([]), 1000), 'D0031')).status, 400);
  assert.equal((await serveWeather(context(memoryStore(), fakeCwa([{ status: 401 }]), 1000), 'D003')).status, 502);
  assert.equal((await serveWeather(context(memoryStore(), fakeCwa([{ status: 200, body: '{"cwaopendata":{}}' }]), 1000), 'D003')).status, 502);
  const empty = '{"cwaopendata":{"Dataset":{"DatasetInfo":{"IssueTime":"2026-11-27T05:00:00+08:00"},"Locations":{"Location":[]}}}}';
  assert.equal((await serveWeather(context(memoryStore(), fakeCwa([{ status: 200, etag: '"e"', body: empty }]), 1000), 'D003')).status, 502, 'a file without points is not kept');
  assert.equal((await serveWeather(context(memoryStore(), fakeCwa([{ status: 200, etag: '"a"', body: sample }]), 1000), 'D999')).status, 404);
});

test('slicing does not depend on the spacing CWA uses', () => {
  const compact = JSON.stringify(JSON.parse(sample));
  const sliced = slicePoints(compact);
  assert.deepEqual(sliced.map(([id]) => id), ['D003', 'D013', 'D015', 'D055', 'D058', 'D078', 'D080']);
  assert.deepEqual(JSON.parse(sliced[6][1]), JSON.parse(sample).cwaopendata.Dataset.Locations.Location[6]);
});

test('braces and escaped quotes inside text do not end the last point early', () => {
  const file = JSON.parse(sample);
  const last = { ...file.cwaopendata.Dataset.Locations.Location[6], Note: 'a "}" b' };
  file.cwaopendata.Dataset.Locations.Location[6] = last;
  const sliced = slicePoints(JSON.stringify(file));
  assert.deepEqual(JSON.parse(sliced[6][1]), last);
});

test('a township comes back as its county file\'s envelope with only that township', async () => {
  const store = memoryStore();
  const cwa = fakeCwa([{ status: 200, etag: '"t"', body: townshipSample }]);
  const result = await serveTownshipWeather(context(store, cwa, 1000), '10004120');
  assert.equal(result.status, 200);
  const dataset = JSON.parse(result.body).cwaopendata.Dataset;
  assert.equal(dataset.DatasetInfo.IssueTime, '2026-11-28T17:00:00+08:00');
  assert.deepEqual(dataset.Locations.Location, [JSON.parse(townshipSample).cwaopendata.Dataset.Locations.Location[0]]);
  assert.equal(cwa.calls[0].url, 'https://cwa.example/fileapi/v1/opendataapi/F-D0047-011?Authorization=test-key&format=JSON');
  assert.deepEqual([...store.state.points.keys()], ['10004120', '10004130'], 'one download fills the county');
  assert.deepEqual(store.state.sources.get('F-D0047-011'), { etag: '"t"', checkedAt: 1000 });
});

test('each county file and the mountain file keep their own check', async () => {
  const store = memoryStore();
  const cwa = fakeCwa([{ status: 200, etag: '"t"', body: townshipSample }, { status: 200, etag: '"a"', body: sample },
    { status: 200, etag: '"m"', body: townshipSample.replaceAll('10004120', '10005110') }]);
  await serveTownshipWeather(context(store, cwa, 1000), '10004130');
  assert.equal((await serveWeather(context(store, cwa, 1001), 'D003')).status, 200, 'a fresh county file does not stand in for the mountain file');
  assert.equal((await serveTownshipWeather(context(store, cwa, 1002), '10005110')).status, 200);
  assert.deepEqual(cwa.calls.map((c) => c.url.split('/').pop().split('?')[0]), ['F-D0047-011', 'F-B0053-033', 'F-D0047-015']);
  assert.equal((await serveTownshipWeather(context(store, cwa, 1003), '10004120')).status, 200);
  assert.equal(cwa.calls.length, 3, 'the 新竹縣 file is still fresh');
});

test('a county file is checked again after an hour with its own ETag', async () => {
  const store = memoryStore();
  const cwa = fakeCwa([{ status: 200, etag: '"t"', body: townshipSample }, { status: 304 }]);
  await serveTownshipWeather(context(store, cwa, 1000), '10004120');
  await serveTownshipWeather(context(store, cwa, 1000 + REVALIDATE_SECONDS), '10004120');
  assert.deepEqual(cwa.calls[1].headers, { 'if-none-match': '"t"' });
  assert.equal(store.state.replaced, 1);
});

test('township refusals: no key, a bad code, an unknown county, CWA never answered, an unknown township', async () => {
  assert.equal((await serveTownshipWeather(context(memoryStore(), fakeCwa([]), 1000, ''), '10004120')).status, 501);
  for (const bad of ['1000412', '100041200', 'D0031000', '1000412a']) {
    assert.equal((await serveTownshipWeather(context(memoryStore(), fakeCwa([]), 1000), bad)).status, 400, bad);
  }
  const none = fakeCwa([]);
  assert.equal((await serveTownshipWeather(context(memoryStore(), none, 1000), '99999010')).status, 404);
  assert.equal(none.calls.length, 0, 'an unknown county never reaches CWA');
  assert.equal((await serveTownshipWeather(context(memoryStore(), fakeCwa([{ status: 401 }]), 1000), '10004120')).status, 502);
  assert.equal((await serveTownshipWeather(context(memoryStore(), fakeCwa([{ status: 200, etag: '"t"', body: townshipSample }]), 1000), '10004999')).status, 404);
});

test('every township code maps to the county file it came from', () => {
  const wrong = Object.entries(townshipDatasets).filter(([code, dataset]) => COUNTY_DATASETS[code.slice(0, 5)] !== dataset);
  assert.deepEqual(wrong, []);
  assert.equal(Object.keys(townshipDatasets).length, 368);
  assert.equal(new Set(Object.values(COUNTY_DATASETS)).size, 22);
});

test('township slicing matches a full parse whatever the spacing', () => {
  for (const text of [townshipSample, JSON.stringify(JSON.parse(townshipSample))]) {
    const sliced = sliceTownships(text);
    assert.deepEqual(sliced.map(([id]) => id), ['10004120', '10004130']);
    assert.deepEqual(sliced.map(([, location]) => JSON.parse(location)), JSON.parse(townshipSample).cwaopendata.Dataset.Locations.Location);
  }
});

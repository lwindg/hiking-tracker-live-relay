// rain-map-v1 §2 against an in-memory store and a fake CWA. Run: node --test test/rain-map.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REVALIDATE_SECONDS, RETRY_SECONDS } from '../src/weather.js';
import { RAIN_MAP_DATASETS, serveRainMap } from '../src/rain-map.js';

const fixture = (dataset) => readFileSync(fileURLToPath(new URL(`../../conformance/fixtures/cwa-${dataset}.json`, import.meta.url)), 'utf8');

const memoryStore = () => {
  const state = { kept: null };
  return {
    state,
    kept: async () => state.kept,
    failed: async (at) => { state.kept = { body: state.kept?.body ?? '', checkedAt: at }; },
    replace: async (body, at) => { state.kept = { body, checkedAt: at }; },
  };
};

// Answers each dataset from its fixture unless `answers` names another reply for it.
const fakeCwa = (answers = {}) => {
  const calls = [];
  const fetchSource = async (url) => {
    calls.push(url);
    const dataset = /opendataapi\/([^?]+)/.exec(url)[1];
    const answer = answers[dataset] ?? { status: 200, body: fixture(dataset) };
    if (answer.throws) throw new TypeError('fetch failed');
    return { status: answer.status, text: async () => answer.body ?? '' };
  };
  return { calls, fetchSource };
};

const context = (store, cwa, now, key = 'test-key') => ({ key, base: 'https://cwa.example', store, fetchSource: cwa.fetchSource, now });

test('the four maps come back with where each image is and when it was sent', async () => {
  const cwa = fakeCwa();
  const result = await serveRainMap(context(memoryStore(), cwa, 1000));
  assert.equal(result.status, 200);
  const { maps } = JSON.parse(result.body);
  assert.deepEqual(maps.map((m) => m.dataset), RAIN_MAP_DATASETS);
  assert.deepEqual(maps[2], { dataset: 'F-C0035-023', sent: '2026-11-27T17:03:20+08:00', url: 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Forecast/F-C0035-023.png' });
  assert.equal(cwa.calls[0], 'https://cwa.example/fileapi/v1/opendataapi/F-C0035-015?Authorization=test-key&format=JSON');
});

test('within an hour no request reaches CWA', async () => {
  const store = memoryStore();
  const cwa = fakeCwa();
  await serveRainMap(context(store, cwa, 1000));
  assert.equal((await serveRainMap(context(store, cwa, 1000 + REVALIDATE_SECONDS - 1))).status, 200);
  assert.equal(cwa.calls.length, 4);
  await serveRainMap(context(store, cwa, 1000 + REVALIDATE_SECONDS));
  assert.equal(cwa.calls.length, 8);
});

for (const [failure, answer] of [
  ['an error status, even with a usable body', { status: 503, body: fixture('F-C0035-024') }],
  ['a network error', { throws: true }],
  ['an image that is not https', { status: 200, body: fixture('F-C0035-024').replace('https://', 'http://') }],
  ['an answer without the image', { status: 200, body: '{"cwaopendata":{"Sent":"2026-11-27T17:03:20+08:00"}}' }],
  ['an answer without its send time', { status: 200, body: fixture('F-C0035-024').replace('"Sent"', '"Sender2"') }],
  ['a body that is not JSON', { status: 200, body: '<html>' }],
]) {
  test(`after ${failure} the last maps stay and the next check waits five minutes`, async () => {
    const store = memoryStore();
    await serveRainMap(context(store, fakeCwa(), 1000));
    const kept = store.state.kept.body;
    const failedAt = 1000 + REVALIDATE_SECONDS;
    const cwa = fakeCwa({ 'F-C0035-024': answer });
    const result = await serveRainMap(context(store, cwa, failedAt));
    assert.deepEqual([result.status, result.body], [200, kept]);
    await serveRainMap(context(store, cwa, failedAt + RETRY_SECONDS - 1));
    assert.equal(cwa.calls.length, 4, 'no retry before five minutes');
    await serveRainMap(context(store, cwa, failedAt + RETRY_SECONDS));
    assert.equal(cwa.calls.length, 8);
  });
}

test('before any usable answer a failure also waits five minutes', async () => {
  const store = memoryStore();
  const cwa = fakeCwa({ 'F-C0035-015': { status: 503 } });
  assert.equal((await serveRainMap(context(store, cwa, 1000))).status, 502);
  assert.equal((await serveRainMap(context(store, cwa, 1000 + RETRY_SECONDS - 1))).status, 502);
  assert.equal(cwa.calls.length, 4, 'no retry before five minutes');
  await serveRainMap(context(store, cwa, 1000 + RETRY_SECONDS));
  assert.equal(cwa.calls.length, 8);
});

test('refusals: no key, and CWA never answered', async () => {
  assert.equal((await serveRainMap(context(memoryStore(), fakeCwa(), 1000, ''))).status, 501);
  assert.equal((await serveRainMap(context(memoryStore(), fakeCwa({ 'F-C0035-015': { status: 401 } }), 1000))).status, 502);
});

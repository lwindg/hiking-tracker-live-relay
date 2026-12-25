// plan-link-v1 against an in-memory store. Run: node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_LINK_LIMITS, landingPage, servePlanLink, sha256Hex, sweepPlanLinks } from '../src/plan-links.js';

const DAY = 86_400;
const T0 = 20_000 * DAY + 3_600;

const memoryStore = (invites = {}) => {
  const links = new Map();
  const counters = new Map();
  const retired = new Map();
  return {
    links,
    counters,
    invites,
    invite: async (hash) => invites[hash] ?? null,
    link: async (shareId) => links.get(shareId) ?? null,
    activeLinks: async (inviteHash, now) => [...links.values()].filter((row) => row.inviteHash === inviteHash && row.expiresAt > now).length,
    bump: async (key, day) => {
      const current = counters.get(key);
      const count = current && current.day === day ? current.count + 1 : 1;
      counters.set(key, { day, count });
      return count;
    },
    retired: async (id, tokenHash, now) => (retired.get(`${id}:${tokenHash}`) ?? 0) > now,
    save: async (row) => { links.set(row.shareId, row); return true; },
    retire: async (id, tokenHash, now) => {
      const existing = links.get(id);
      if (existing && existing.expiresAt > now && existing.tokenHash !== tokenHash) return 403;
      links.delete(id);
      retired.set(`${id}:${tokenHash}`, now + PLAN_LINK_LIMITS.maxLifetimeSeconds);
      return 204;
    },
    sweep: async (now, day) => {
      [...links.values()].filter((row) => row.expiresAt <= now).forEach((row) => links.delete(row.shareId));
      [...counters.entries()].filter(([, value]) => value.day < day).forEach(([key]) => counters.delete(key));
    },
  };
};

const id = (n) => `share${String(n).padStart(17, '0')}`;
const SHARE = 'AAAAAAAAAAAAAAAAAAAAAA';
const TOKEN = 'T'.repeat(43);
const OTHER_TOKEN = 'U'.repeat(43);
const CODE = 'invite-code-1';

const withInvite = async (extra = {}) => memoryStore({ [await sha256Hex(CODE)]: { revokedAt: null }, ...extra });

const put = (store, now, { shareId = SHARE, invite = CODE, token = TOKEN, version = 1, expiresAt = now + 30 * DAY, sealed = 'c2VhbGVk', text } = {}) =>
  servePlanLink({ store, now }, {
    method: 'PUT', shareId, invite, token,
    text: text ?? JSON.stringify({ version, expiresAt, sealed }),
  });

const get = (store, now, { shareId = SHARE, have } = {}) => servePlanLink({ store, now }, { method: 'GET', shareId, have });

const del = (store, now, { shareId = SHARE, token = TOKEN } = {}) => servePlanLink({ store, now }, { method: 'DELETE', shareId, token });

const body = (result) => JSON.parse(result.body);

test('a valid invite creates a link and anyone with the id reads it back', async () => {
  const store = await withInvite();
  const created = await put(store, T0, { version: 1, sealed: 'c2VhbGVk' });
  assert.equal(created.status, 201);
  assert.deepEqual(body(created), { version: 1 });
  const read = await get(store, T0 + 5);
  assert.equal(read.status, 200);
  assert.deepEqual(body(read), { version: 1, expiresAt: T0 + 30 * DAY, updatedAt: T0, sealed: 'c2VhbGVk' });
  assert.equal(read.headers['access-control-allow-origin'], '*');
});

test('the relay keeps only hashes of the invite and the write token', async () => {
  const store = await withInvite();
  await put(store, T0);
  const row = store.links.get(SHARE);
  assert.equal(row.tokenHash, await sha256Hex(TOKEN));
  assert.equal(row.inviteHash, await sha256Hex(CODE));
  assert.ok(!JSON.stringify(row).includes(TOKEN) && !JSON.stringify(row).includes(CODE));
});

test('sha256Hex is the standard digest', async () => {
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('a missing, unknown or revoked invite cannot create a link', async () => {
  const revoked = await sha256Hex('old-code-1');
  const store = await withInvite({ [revoked]: { revokedAt: T0 - 10 } });
  assert.equal((await put(store, T0, { invite: null })).status, 401);
  assert.equal((await put(store, T0, { invite: 'not-a-code' })).status, 401);
  assert.equal((await put(store, T0, { invite: 'old-code-1' })).status, 401);
  assert.equal(store.links.size, 0);
});

test('an update needs the write token and a larger version', async () => {
  const store = await withInvite();
  await put(store, T0, { version: 1, sealed: 'b25l' });
  assert.equal((await put(store, T0 + 1, { version: 2, token: OTHER_TOKEN, sealed: 'dHdv' })).status, 403);
  assert.equal((await put(store, T0 + 1, { version: 1, sealed: 'dHdv' })).status, 409);
  assert.equal(body(await get(store, T0 + 2)).sealed, 'b25l');
  const updated = await put(store, T0 + 3, { version: 2, sealed: 'dHdv' });
  assert.equal(updated.status, 200);
  assert.deepEqual(body(updated), { version: 2 });
  assert.deepEqual(body(await get(store, T0 + 4)), { version: 2, expiresAt: T0 + 3 + 30 * DAY, updatedAt: T0 + 3, sealed: 'dHdv' });
});

test('an update may shorten the expiry', async () => {
  const store = await withInvite();
  await put(store, T0, { version: 1, expiresAt: T0 + 30 * DAY });
  await put(store, T0 + 1, { version: 2, expiresAt: T0 + 2 * DAY });
  assert.equal(body(await get(store, T0 + 2)).expiresAt, T0 + 2 * DAY);
});

test('after its invite is revoked a link stays readable but cannot be updated', async () => {
  const store = await withInvite();
  await put(store, T0, { version: 1 });
  store.invites[await sha256Hex(CODE)] = { revokedAt: T0 + 5 };
  assert.equal((await put(store, T0 + 10, { version: 2 })).status, 401);
  assert.equal((await get(store, T0 + 11)).status, 200);
  assert.equal((await del(store, T0 + 12)).status, 204, 'the owner may still delete it');
  assert.equal((await get(store, T0 + 13)).status, 404);
});

test('an update with a valid invite still fails when the link was created under a revoked one', async () => {
  const store = await withInvite({ [await sha256Hex('second-code')]: { revokedAt: null } });
  await put(store, T0, { version: 1 });
  store.invites[await sha256Hex(CODE)] = { revokedAt: T0 + 5 };
  assert.equal((await put(store, T0 + 10, { version: 2, invite: 'second-code' })).status, 401);
});

test('have answers 204 without the content until a newer version arrives', async () => {
  const store = await withInvite();
  await put(store, T0, { version: 3 });
  const same = await get(store, T0 + 1, { have: '3' });
  assert.equal(same.status, 204);
  assert.equal(same.body, null);
  assert.equal((await get(store, T0 + 1, { have: '7' })).status, 204);
  assert.equal((await get(store, T0 + 1, { have: '2' })).status, 200);
  assert.equal((await get(store, T0 + 1, { have: 'x' })).status, 400);
});

test('an unknown or expired link reads as 404, before the sweep removes it', async () => {
  const store = await withInvite();
  const missing = await get(store, T0);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers['access-control-allow-origin'], '*', 'a page reading the link sees the 404 too');
  await put(store, T0, { expiresAt: T0 + 100 });
  assert.equal((await get(store, T0 + 99)).status, 200);
  assert.equal((await get(store, T0 + 100)).status, 404);
  assert.equal(store.links.size, 1);
  await sweepPlanLinks(store, T0 + 100);
  assert.equal(store.links.size, 0);
});

test('an expired link is gone for the owner too: a new upload starts again at any version', async () => {
  const store = await withInvite();
  await put(store, T0, { version: 5, expiresAt: T0 + 100 });
  const again = await put(store, T0 + 200, { version: 1, token: OTHER_TOKEN });
  assert.equal(again.status, 201);
});

test('expiry must lie ahead and within 400 days', async () => {
  const store = await withInvite();
  assert.equal((await put(store, T0, { expiresAt: T0 })).status, 410);
  assert.equal((await put(store, T0, { expiresAt: T0 + 400 * DAY + 1 })).status, 400);
  assert.equal((await put(store, T0, { expiresAt: T0 + 400 * DAY })).status, 201);
});

test('delete needs the write token and is idempotent', async () => {
  const store = await withInvite();
  await put(store, T0);
  assert.equal((await del(store, T0 + 1, { token: OTHER_TOKEN })).status, 403);
  assert.equal((await get(store, T0 + 2)).status, 200);
  assert.equal((await del(store, T0 + 3)).status, 204);
  assert.equal((await get(store, T0 + 4)).status, 404);
  assert.equal((await del(store, T0 + 5)).status, 204);
});

test('malformed requests are refused with 400', async () => {
  const store = await withInvite();
  assert.equal((await put(store, T0, { shareId: 'short' })).status, 400);
  assert.equal((await put(store, T0, { token: 'short' })).status, 400);
  assert.equal((await put(store, T0, { token: null })).status, 400);
  assert.equal((await put(store, T0, { text: 'not json' })).status, 400);
  assert.equal((await put(store, T0, { version: 0 })).status, 400);
  assert.equal((await put(store, T0, { version: 1.5 })).status, 400);
  assert.equal((await put(store, T0, { sealed: 'not base64url!' })).status, 400);
  assert.equal((await put(store, T0, { sealed: '' })).status, 400);
  assert.equal((await get(store, T0, { shareId: 'a/b' })).status, 400);
  assert.equal((await del(store, T0, { token: null })).status, 400);
  assert.equal(store.links.size, 0);
});

test('a sealed plan above 1 MiB is refused with 413', async () => {
  const store = await withInvite();
  const limit = PLAN_LINK_LIMITS.sealedChars;
  assert.equal(limit, Math.ceil((1_048_576 * 4) / 3));
  assert.equal((await put(store, T0, { sealed: 'A'.repeat(limit + 1) })).status, 413);
  assert.equal((await put(store, T0, { sealed: 'A'.repeat(limit) })).status, 201);
});

test('one invite holds at most 20 live links and creates at most 10 a day', async () => {
  const store = await withInvite();
  const statuses = [];
  for (let n = 1; n <= 11; n += 1) statuses.push((await put(store, T0, { shareId: id(n) })).status);
  assert.deepEqual(statuses, [...Array(10).fill(201), 429]);
  for (let n = 11; n <= 20; n += 1) assert.equal((await put(store, T0 + DAY, { shareId: id(n) })).status, 201, `link ${n}`);
  assert.equal((await put(store, T0 + 2 * DAY, { shareId: id(21) })).status, 429, 'twenty live links');
  await del(store, T0 + 2 * DAY, { shareId: id(1) });
  assert.equal((await put(store, T0 + 2 * DAY, { shareId: id(21) })).status, 201, 'a deleted link frees a place');
});

test('a link takes at most 30 updates a day', async () => {
  const store = await withInvite();
  await put(store, T0, { version: 1 });
  const statuses = [];
  for (let v = 2; v <= 32; v += 1) statuses.push((await put(store, T0 + v, { version: v })).status);
  assert.deepEqual(statuses, [...Array(30).fill(200), 429]);
  assert.equal((await put(store, T0 + DAY, { version: 33 })).status, 200, 'a new UTC day starts again');
});

test('a link answers at most 1,000 reads a day, checks included', async () => {
  const store = await withInvite();
  await put(store, T0, { version: 1 });
  for (let n = 1; n <= 1000; n += 1) assert.notEqual((await get(store, T0, { have: n % 2 ? '1' : undefined })).status, 429);
  assert.equal((await get(store, T0, { have: '1' })).status, 429);
  assert.equal((await get(store, T0 + DAY)).status, 200);
});

test('refused writes do not use up the daily counts', async () => {
  const store = await withInvite();
  await put(store, T0, { version: 1 });
  for (let n = 0; n < 40; n += 1) await put(store, T0, { version: 1 });
  assert.equal((await put(store, T0, { version: 2 })).status, 200);
});

test('the sweep drops counters of earlier days', async () => {
  const store = await withInvite();
  await put(store, T0);
  await get(store, T0);
  assert.ok(store.counters.size > 0);
  await sweepPlanLinks(store, T0 + DAY);
  assert.equal(store.counters.size, 0);
});

test('the landing page names the app link in the visitor language and never the content', () => {
  const zh = landingPage('zh-TW,zh;q=0.9,en;q=0.8');
  assert.match(zh, /<html lang="zh-Hant">/);
  assert.match(zh, /用 App 開啟/);
  assert.match(zh, /行程 › ＋ › 從連結加入/);
  assert.match(landingPage('ja-JP,ja;q=0.9'), /<html lang="ja">/);
  const en = landingPage('fr-FR');
  assert.match(en, /<html lang="en">/);
  assert.match(en, /Open in the app/);
  assert.match(en, /hikingtracker:\/\/plan-link\?u=/);
  assert.match(en, /encodeURIComponent\(location\.href\)/);
  assert.match(landingPage(undefined), /<html lang="en">/);
});

// pairing-v1 against an in-memory store and SQLite. Run: node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAIRING_LIMITS, d1PairingStore, servePairing, sweepPairing } from '../src/pairing.js';
import { sha256Hex } from '../src/plan-links.js';
import worker from '../src/index.js';
import { migratedRelayDatabase } from './relay-database.mjs';

const DAY = 86_400;
const T0 = 20_000 * DAY + 3_600;

const memoryStore = (invites = {}) => {
  const inboxes = new Map();
  const deliveries = new Map();
  const counters = new Map();
  return {
    inboxes,
    deliveries,
    invites,
    invite: async (hash) => invites[hash] ?? null,
    inbox: async (inboxId) => inboxes.get(inboxId) ?? null,
    liveInboxes: async (inviteHash, now) =>
      [...inboxes.values()].filter((row) => row.inviteHash === inviteHash && row.expiresAt > now && row.closedAt === null).length,
    saveInbox: async (row) => { inboxes.set(row.inboxId, row); return true; },
    markInbox: async (inbox, field, now) => {
      const current = inboxes.get(inbox.inboxId);
      if (current?.[field] === null && current.proofHash === inbox.proofHash) {
        inboxes.set(inbox.inboxId, { ...current, [field]: now });
      }
    },
    deliveriesOf: async (inboxId) => [...(deliveries.get(inboxId) ?? new Map()).values()].sort((a, b) => a.createdAt - b.createdAt),
    saveDelivery: async (row, inbox) => {
      const of = deliveries.get(row.inboxId) ?? new Map();
      const current = of.get(row.shareId);
      of.set(row.shareId, { ...row, reply: current?.reply ?? null, repliedAt: current?.repliedAt ?? null });
      deliveries.set(row.inboxId, of);
      inboxes.set(row.inboxId, { ...inbox, lastDeliveryAt: row.createdAt, expiresAt: row.createdAt + PAIRING_LIMITS.maxLifetimeSeconds });
      return true;
    },
    saveReply: async (inboxId, shareId, reply, repliedAt) => {
      const of = deliveries.get(inboxId);
      of.set(shareId, { ...of.get(shareId), reply, repliedAt });
    },
    markRead: async (inboxId, unread, now) => {
      const of = deliveries.get(inboxId) ?? new Map();
      unread.forEach(({ shareId, sealed }) => {
        const current = of.get(shareId);
        if (current?.sealed === sealed && current.readAt === null) of.set(shareId, { ...current, readAt: now });
      });
    },
    removeInbox: async (inboxId) => { inboxes.delete(inboxId); deliveries.delete(inboxId); },
    bump: async (key, day) => {
      const current = counters.get(key);
      const count = current && current.day === day ? current.count + 1 : 1;
      counters.set(key, { day, count });
      return count;
    },
    sweep: async (now, day) => {
      [...inboxes.values()].filter((row) => row.expiresAt <= now).forEach((row) => { inboxes.delete(row.inboxId); deliveries.delete(row.inboxId); });
      [...counters.entries()].filter(([, value]) => value.day < day).forEach(([key]) => counters.delete(key));
    },
  };
};

const INBOX = 'AAAAAAAAAAAAAAAAAAAAAA';
const inboxN = (n) => `inbox${String(n).padStart(17, '0')}`;
const SHARE = 'BBBBBBBBBBBBBBBBBBBBBB';
const SHARE2 = 'CCCCCCCCCCCCCCCCCCCCCC';
const TOKEN = 'T'.repeat(43);
const OTHER_TOKEN = 'U'.repeat(43);
const PROOF = 'P'.repeat(43);
const CODE = 'invite-code-1';
const OTHER_CODE = 'invite-code-2';

const withInvites = async (extra = {}) => memoryStore({
  [await sha256Hex(CODE)]: { revokedAt: null, inboxLimit: null },
  [await sha256Hex(OTHER_CODE)]: { revokedAt: null, inboxLimit: null },
  ...extra,
});

const create = async (store, now, { inboxId = INBOX, invite = CODE, token = TOKEN, header = 'aGVhZGVy', proofHash, expiresAt = now + 180 * DAY, text } = {}) =>
  servePairing({ store, now }, {
    action: 'create', inboxId, invite, token,
    text: text ?? JSON.stringify({ header, proofHash: proofHash ?? await sha256Hex(PROOF), expiresAt }),
  });

const deliver = (store, now, { inboxId = INBOX, shareId = SHARE, invite = CODE, token = TOKEN, sealed = 'ZGVsaXZlcnk', text } = {}) =>
  servePairing({ store, now }, { action: 'deliver', inboxId, shareId, invite, token, text: text ?? JSON.stringify({ sealed }) });

const read = (store, now, { inboxId = INBOX } = {}) => servePairing({ store, now }, { action: 'read', inboxId });

const prove = (store, now, action, { inboxId = INBOX, proof = PROOF } = {}) =>
  servePairing({ store, now }, { action, inboxId, text: JSON.stringify({ proof }) });

const status = (store, now, inboxes) => servePairing({ store, now }, { action: 'status', text: JSON.stringify({ inboxes }) });

const reply = (store, now, { inboxId = INBOX, shareId = SHARE, proof = PROOF, value = 'deleted', at = now, text } = {}) =>
  servePairing({ store, now }, { action: 'reply', inboxId, shareId, text: text ?? JSON.stringify({ proof, reply: value, at }) });

const remove = (store, now, { inboxId = INBOX, token = TOKEN } = {}) => servePairing({ store, now }, { action: 'delete', inboxId, token });

const body = (result) => JSON.parse(result.body);

test('a valid invite creates an inbox, and the same id cannot be created twice', async () => {
  const store = await withInvites();
  assert.equal((await create(store, T0)).status, 201);
  assert.equal((await create(store, T0 + 1)).status, 409);
});

test('creating needs a valid, unrevoked invite and well-formed ids', async () => {
  const store = await withInvites({ [await sha256Hex('revoked')]: { revokedAt: T0 - 1, inboxLimit: null } });
  assert.equal((await create(store, T0, { invite: 'unknown' })).status, 401);
  assert.equal((await create(store, T0, { invite: 'revoked' })).status, 401);
  assert.equal((await create(store, T0, { invite: null })).status, 401);
  assert.equal((await create(store, T0, { inboxId: 'short' })).status, 400);
  assert.equal((await create(store, T0, { token: 'short' })).status, 400);
  assert.equal((await create(store, T0, { proofHash: 'not-hex' })).status, 400);
  assert.equal((await create(store, T0, { text: '{' })).status, 400);
  assert.equal(store.inboxes.size, 0);
});

test('an inbox lives at most 180 days from creation', async () => {
  const store = await withInvites();
  assert.equal((await create(store, T0, { expiresAt: T0 })).status, 410);
  assert.equal((await create(store, T0, { expiresAt: T0 + 180 * DAY })).status, 201);
  assert.equal(store.inboxes.get(INBOX).expiresAt, T0 + 180 * DAY);
});

test('a phone clock ahead of the relay gets the longest life instead of a refusal', async () => {
  const store = await withInvites();
  assert.equal((await create(store, T0, { expiresAt: T0 + 180 * DAY + 1 })).status, 201);
  assert.equal(store.inboxes.get(INBOX).expiresAt, T0 + 180 * DAY);
});

test('a header over 16 KiB is refused with 413', async () => {
  const store = await withInvites();
  assert.equal((await create(store, T0, { header: 'h'.repeat(PAIRING_LIMITS.sealedChars + 1) })).status, 413);
  assert.equal((await create(store, T0, { header: 'h'.repeat(PAIRING_LIMITS.sealedChars) })).status, 201);
});

test('an invite holds 200 live inboxes by default and says so when full', async () => {
  const store = await withInvites();
  for (let n = 1; n <= 200; n += 1) assert.equal((await create(store, T0, { inboxId: inboxN(n) })).status, 201);
  const full = await create(store, T0, { inboxId: inboxN(201) });
  assert.equal(full.status, 429);
  assert.deepEqual(body(full), { error: 'inbox_limit', limit: 200 });
  assert.equal((await create(store, T0, { inboxId: inboxN(201), invite: OTHER_CODE })).status, 201);
});

test('an invite may carry its own inbox limit', async () => {
  const store = await withInvites({ [await sha256Hex('pro')]: { revokedAt: null, inboxLimit: 3 } });
  for (let n = 1; n <= 3; n += 1) assert.equal((await create(store, T0, { inboxId: inboxN(n), invite: 'pro' })).status, 201);
  assert.deepEqual(body(await create(store, T0, { inboxId: inboxN(4), invite: 'pro' })), { error: 'inbox_limit', limit: 3 });
});

test('closed and expired inboxes free their place under the limit', async () => {
  const store = await withInvites({ [await sha256Hex('pro')]: { revokedAt: null, inboxLimit: 2 } });
  await create(store, T0, { inboxId: inboxN(1), invite: 'pro', expiresAt: T0 + DAY });
  await create(store, T0, { inboxId: inboxN(2), invite: 'pro' });
  assert.equal((await create(store, T0, { inboxId: inboxN(3), invite: 'pro' })).status, 429);
  assert.equal((await prove(store, T0, 'close', { inboxId: inboxN(2) })).status, 204);
  assert.equal((await create(store, T0, { inboxId: inboxN(3), invite: 'pro' })).status, 201);
  assert.equal((await create(store, T0 + DAY, { inboxId: inboxN(4), invite: 'pro' })).status, 201);
});

const created = async (now = T0, options = {}) => {
  const store = await withInvites(options.invites);
  assert.equal((await create(store, now, options)).status, 201);
  return store;
};

test('the write token and a valid invite put a delivery that anyone with the id reads', async () => {
  const store = await created();
  assert.equal((await deliver(store, T0 + 10, { sealed: 'Zmlyc3Q' })).status, 201);
  const result = await read(store, T0 + 20);
  assert.equal(result.status, 200);
  assert.deepEqual(body(result), { header: 'aGVhZGVy', deliveries: [{ shareId: SHARE, sealed: 'Zmlyc3Q', createdAt: T0 + 10 }] });
});

test('delivering the same share again replaces it, a new share adds one', async () => {
  const store = await created();
  await deliver(store, T0 + 10, { sealed: 'Zmlyc3Q' });
  assert.equal((await deliver(store, T0 + 20, { sealed: 'c2Vjb25k' })).status, 200);
  assert.equal((await deliver(store, T0 + 30, { shareId: SHARE2, sealed: 'dGhpcmQ' })).status, 201);
  assert.deepEqual(body(await read(store, T0 + 40)).deliveries.map((d) => [d.shareId, d.sealed]), [[SHARE, 'c2Vjb25k'], [SHARE2, 'dGhpcmQ']]);
});

const sqliteDatabase = async (testContext) => {
  const database = migratedRelayDatabase(testContext);
  await database.prepare('INSERT INTO invites (code_hash, created_at) VALUES (?, ?)').bind(await sha256Hex(CODE), T0).run();
  return database;
};

const sqliteStore = async (testContext) => d1PairingStore(await sqliteDatabase(testContext));

const deleteDeliveryRoute = (database, { inboxId = INBOX, shareId = SHARE, token = TOKEN } = {}) => {
  const headers = token === null ? {} : { 'x-write-token': token };
  const request = new Request(`https://relay.example/v1/r/${inboxId}/d/${shareId}`, { method: 'DELETE', headers });
  return worker.fetch(request, { DB: database });
};

test('deleting a delivery keeps the other plans and recipients and removes its reply', async (testContext) => {
  const database = await sqliteDatabase(testContext);
  const store = d1PairingStore(database);
  const now = Math.floor(Date.now() / 1000);
  const secondInbox = inboxN(2);
  assert.equal((await create(store, now)).status, 201);
  assert.equal((await create(store, now, { inboxId: secondInbox, token: OTHER_TOKEN })).status, 201);
  assert.equal((await deliver(store, now)).status, 201);
  assert.equal((await deliver(store, now, { shareId: SHARE2 })).status, 201);
  assert.equal((await deliver(store, now, { inboxId: secondInbox, token: OTHER_TOKEN })).status, 201);
  assert.equal((await reply(store, now)).status, 204);

  assert.equal((await deleteDeliveryRoute(database)).status, 204);
  assert.equal((await deleteDeliveryRoute(database)).status, 204);
  assert.equal((await reply(store, now)).status, 404);
  assert.deepEqual(body(await read(store, now)).deliveries.map((row) => row.shareId), [SHARE2]);
  assert.deepEqual(body(await read(store, now, { inboxId: secondInbox })).deliveries.map((row) => row.shareId), [SHARE]);
});

test('deleting a delivery requires the inbox write token and accepts a closed inbox', async (testContext) => {
  const database = await sqliteDatabase(testContext);
  const store = d1PairingStore(database);
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await create(store, now)).status, 201);
  assert.equal((await deliver(store, now)).status, 201);
  assert.equal((await prove(store, now, 'close')).status, 204);
  const query = [{ inboxId: INBOX, writeToken: TOKEN }];
  const before = body(await status(store, now, query)).inboxes[0];

  assert.equal((await deleteDeliveryRoute(database, { token: null })).status, 400);
  assert.equal((await deleteDeliveryRoute(database, { token: OTHER_TOKEN })).status, 403);
  assert.deepEqual(body(await status(store, now, query)).inboxes[0], before);
  assert.equal((await deleteDeliveryRoute(database)).status, 204);
  assert.deepEqual(body(await status(store, now, query)).inboxes[0], { ...before, deliveries: [] });
});

test('reading the old sealed delivery does not mark a concurrent replacement read', async (testContext) => {
  const store = await sqliteStore(testContext);
  assert.equal((await create(store, T0)).status, 201);
  await deliver(store, T0, { sealed: 'Zmlyc3Q' });
  const markRead = store.markRead;
  const reading = {
    ...store,
    markRead: async (...args) => {
      await deliver(store, T0, { sealed: 'c2Vjb25k' });
      await markRead(...args);
    },
  };
  const query = [{ inboxId: INBOX, writeToken: TOKEN }];
  assert.equal(body(await read(reading, T0)).deliveries[0].sealed, 'Zmlyc3Q');
  assert.deepEqual(body(await status(store, T0, query)).inboxes[0].deliveries, [{ shareId: SHARE, readAt: null, reply: null, repliedAt: null }]);
  assert.equal(body(await read(store, T0 + 1)).deliveries[0].sealed, 'c2Vjb25k');
  assert.deepEqual(body(await status(store, T0 + 1, query)).inboxes[0].deliveries, [{ shareId: SHARE, readAt: T0 + 1, reply: null, repliedAt: null }]);
});

test('delivering needs the write token and a still valid invite', async () => {
  const revoked = await sha256Hex(CODE);
  const store = await created();
  assert.equal((await deliver(store, T0, { token: OTHER_TOKEN })).status, 403);
  assert.equal((await deliver(store, T0, { invite: 'unknown' })).status, 401);
  assert.equal((await deliver(store, T0, { invite: null })).status, 401);
  assert.equal((await deliver(store, T0, { shareId: 'short' })).status, 400);
  assert.equal((await deliver(store, T0, { sealed: 's'.repeat(PAIRING_LIMITS.sealedChars + 1) })).status, 413);
  store.invites[revoked] = { revokedAt: T0 + 5, inboxLimit: null };
  assert.equal((await deliver(store, T0 + 10)).status, 401);
  assert.equal(store.deliveries.size, 0);
});

test('a delivery keeps the inbox for 180 more days, without one it expires', async () => {
  const kept = await created(T0, { expiresAt: T0 + DAY });
  await deliver(kept, T0 + 3_600);
  assert.equal((await read(kept, T0 + 2 * DAY)).status, 200);
  assert.equal((await read(kept, T0 + 3_600 + 180 * DAY)).status, 404);
  const lapsed = await created(T0, { expiresAt: T0 + DAY });
  assert.equal((await read(lapsed, T0 + DAY)).status, 404);
  assert.equal((await deliver(lapsed, T0 + DAY)).status, 404);
});

test('reading records only the first time each delivery is returned', async () => {
  const store = await created();
  await deliver(store, T0 + 10);
  await read(store, T0 + 20);
  await read(store, T0 + 30);
  await deliver(store, T0 + 40, { shareId: SHARE2 });
  await read(store, T0 + 50);
  const readAt = [...store.deliveries.get(INBOX).values()].map((d) => [d.shareId, d.readAt]);
  assert.deepEqual(readAt, [[SHARE, T0 + 20], [SHARE2, T0 + 50]]);
});

test('an unknown inbox reads as 404 and a malformed id as 400', async () => {
  const store = await withInvites();
  assert.equal((await read(store, T0)).status, 404);
  assert.equal((await read(store, T0, { inboxId: 'x' })).status, 400);
});

test('accepting and closing need the proof and are recorded once', async () => {
  const store = await created();
  assert.equal((await prove(store, T0 + 10, 'accept', { proof: 'Q'.repeat(43) })).status, 403);
  assert.equal((await prove(store, T0 + 20, 'accept')).status, 204);
  assert.equal((await prove(store, T0 + 30, 'accept')).status, 204);
  assert.equal(store.inboxes.get(INBOX).acceptedAt, T0 + 20);
  assert.equal((await prove(store, T0 + 40, 'close')).status, 204);
  assert.equal((await prove(store, T0 + 50, 'close')).status, 204);
  assert.equal(store.inboxes.get(INBOX).closedAt, T0 + 40);
  assert.equal((await prove(store, T0, 'accept', { inboxId: inboxN(9) })).status, 404);
});

test('a closed inbox reads and takes deliveries as gone', async () => {
  const store = await created();
  await deliver(store, T0 + 10);
  await prove(store, T0 + 20, 'close');
  assert.equal((await read(store, T0 + 30)).status, 404);
  assert.equal((await deliver(store, T0 + 30, { shareId: SHARE2 })).status, 404);
});

test('an inbox takes 30 deliveries and 1,000 reads a day', async () => {
  const store = await created();
  for (let n = 1; n <= 30; n += 1) assert.notEqual((await deliver(store, T0 + n)).status, 429);
  assert.equal((await deliver(store, T0 + 31)).status, 429);
  assert.equal((await deliver(store, T0 + DAY)).status, 200);
  for (let n = 1; n <= 1_000; n += 1) assert.equal((await read(store, T0 + DAY + n)).status, 200);
  assert.equal((await read(store, T0 + DAY + 1_001)).status, 429);
});

test('status tells the creator when the inbox was accepted, closed and each delivery read', async () => {
  const store = await created();
  await deliver(store, T0 + 10);
  await deliver(store, T0 + 20, { shareId: SHARE2 });
  await prove(store, T0 + 30, 'accept');
  await read(store, T0 + 40);
  await deliver(store, T0 + 50, { shareId: SHARE2 });
  const result = await status(store, T0 + 60, [{ inboxId: INBOX, writeToken: TOKEN }]);
  assert.equal(result.status, 200);
  assert.deepEqual(body(result), {
    inboxes: [{
      inboxId: INBOX, state: 'live', acceptedAt: T0 + 30, closedAt: null, expiresAt: T0 + 50 + 180 * DAY, lastDeliveryAt: T0 + 50,
      deliveries: [{ shareId: SHARE, readAt: T0 + 40, reply: null, repliedAt: null }, { shareId: SHARE2, readAt: null, reply: null, repliedAt: null }],
    }],
  });
});

test('status reports a closed inbox as live with its closing time', async () => {
  const store = await created();
  await prove(store, T0 + 30, 'close');
  const [entry] = body(await status(store, T0 + 40, [{ inboxId: INBOX, writeToken: TOKEN }])).inboxes;
  assert.equal(entry.state, 'live');
  assert.equal(entry.closedAt, T0 + 30);
});

test('status answers gone for a wrong token, an unknown or an expired inbox alike', async () => {
  const store = await created(T0, { expiresAt: T0 + DAY });
  const result = body(await status(store, T0 + 10, [
    { inboxId: INBOX, writeToken: OTHER_TOKEN },
    { inboxId: inboxN(7), writeToken: TOKEN },
  ]));
  assert.deepEqual(result, { inboxes: [{ inboxId: INBOX, state: 'gone' }, { inboxId: inboxN(7), state: 'gone' }] });
  assert.deepEqual(body(await status(store, T0 + DAY, [{ inboxId: INBOX, writeToken: TOKEN }])), { inboxes: [{ inboxId: INBOX, state: 'gone' }] });
});

test('status takes at most 200 inboxes and well-formed entries', async () => {
  const store = await withInvites();
  const many = (n) => Array.from({ length: n }, (_, i) => ({ inboxId: inboxN(i + 1), writeToken: TOKEN }));
  assert.equal((await status(store, T0, many(200))).status, 200);
  assert.equal((await status(store, T0, many(201))).status, 400);
  assert.equal((await status(store, T0, [{ inboxId: 'x', writeToken: TOKEN }])).status, 400);
  assert.equal((await servePairing({ store, now: T0 }, { action: 'status', text: '{}' })).status, 400);
});

test('an inbox answers status 1,000 times a day', async () => {
  const store = await created();
  const ask = (now) => status(store, now, [{ inboxId: INBOX, writeToken: TOKEN }]);
  for (let n = 1; n <= 1_000; n += 1) assert.equal((await ask(T0 + n)).status, 200);
  assert.equal((await ask(T0 + 1_001)).status, 429);
  assert.equal((await ask(T0 + DAY)).status, 200);
});

test('the write token deletes an inbox with its deliveries', async () => {
  const store = await created();
  await deliver(store, T0 + 10);
  assert.equal((await remove(store, T0 + 20, { token: OTHER_TOKEN })).status, 403);
  assert.equal((await remove(store, T0 + 20)).status, 204);
  assert.equal(store.inboxes.size, 0);
  assert.equal(store.deliveries.size, 0);
  assert.equal((await remove(store, T0 + 30)).status, 404);
  assert.equal((await remove(store, T0 + 30, { token: 'short' })).status, 400);
});

test('the daily sweep deletes expired inboxes and their deliveries and keeps the rest', async () => {
  const store = await withInvites();
  await create(store, T0, { inboxId: inboxN(1), expiresAt: T0 + DAY });
  await create(store, T0, { inboxId: inboxN(2) });
  await deliver(store, T0 + 10, { inboxId: inboxN(1) });
  await deliver(store, T0 + 10, { inboxId: inboxN(2) });
  store.inboxes.set(inboxN(1), { ...store.inboxes.get(inboxN(1)), expiresAt: T0 + DAY });
  await sweepPairing(store, T0 + DAY);
  assert.deepEqual([...store.inboxes.keys()], [inboxN(2)]);
  assert.deepEqual([...store.deliveries.keys()], [inboxN(2)]);
});

test('the pairing landing page opens the app at the pair scheme and names no one', async () => {
  const { landingPage } = await import('../src/plan-links.js');
  const zh = landingPage('zh-TW,zh;q=0.9', 'pair');
  assert.match(zh, /hikingtracker:\/\/pair\?u=/);
  assert.doesNotMatch(zh, /plan-link\?u=/);
  assert.match(zh, /配對/);
  assert.match(landingPage('ja', 'pair'), /lang="ja"/);
  assert.match(landingPage('en-US', 'pair'), /pairing/i);
  assert.match(landingPage('en-US'), /hikingtracker:\/\/plan-link\?u=/);
});

test('an inbox whose own invite is revoked takes no deliveries, even with another valid invite', async () => {
  const store = await created();
  store.invites[await sha256Hex(CODE)] = { revokedAt: T0 + 5, inboxLimit: null };
  assert.equal((await deliver(store, T0 + 10, { invite: OTHER_CODE })).status, 401);
  assert.equal((await read(store, T0 + 20)).status, 200);
});

const query = [{ inboxId: INBOX, writeToken: TOKEN }];
const deliveriesOf = async (store, now) => body(await status(store, now, query)).inboxes[0].deliveries;

test('the proof replies to a delivery, and status tells the creator the latest reply', async () => {
  const store = await created();
  await deliver(store, T0 + 10);
  await deliver(store, T0 + 10, { shareId: SHARE2 });
  assert.equal((await reply(store, T0 + 20, { proof: 'Q'.repeat(43) })).status, 403);
  assert.equal((await reply(store, T0 + 30, { at: T0 + 25 })).status, 204);
  assert.deepEqual(await deliveriesOf(store, T0 + 40), [
    { shareId: SHARE, readAt: null, reply: 'deleted', repliedAt: T0 + 25 },
    { shareId: SHARE2, readAt: null, reply: null, repliedAt: null },
  ]);
  assert.equal((await reply(store, T0 + 50, { value: 'joined' })).status, 204);
  assert.deepEqual((await deliveriesOf(store, T0 + 60))[0], { shareId: SHARE, readAt: null, reply: 'joined', repliedAt: T0 + 50 });
});

test('a reply time ahead of the relay is stored as the relay time', async () => {
  const store = await created();
  await deliver(store, T0 + 10);
  assert.equal((await reply(store, T0 + 20, { at: T0 + 9_999 })).status, 204);
  assert.equal((await deliveriesOf(store, T0 + 30))[0].repliedAt, T0 + 20);
});

test('a reply needs a known reply, a whole time and well-formed ids', async () => {
  const store = await created();
  await deliver(store, T0 + 10);
  assert.equal((await reply(store, T0 + 20, { value: 'left' })).status, 400);
  assert.equal((await reply(store, T0 + 20, { at: 1.5 })).status, 400);
  assert.equal((await reply(store, T0 + 20, { at: -1 })).status, 400);
  assert.equal((await reply(store, T0 + 20, { at: '1' })).status, 400);
  assert.equal((await reply(store, T0 + 20, { shareId: 'short' })).status, 400);
  assert.equal((await reply(store, T0 + 20, { inboxId: 'short' })).status, 400);
  assert.equal((await reply(store, T0 + 20, { proof: 'short' })).status, 400);
  assert.equal((await reply(store, T0 + 20, { text: '{' })).status, 400);
  assert.equal((await deliveriesOf(store, T0 + 30))[0].reply, null);
});

test('a reply to a missing delivery, or in an unknown, closed or expired inbox, is 404', async () => {
  const store = await created(T0, { expiresAt: T0 + DAY });
  await deliver(store, T0 + 10, { inboxId: INBOX });
  assert.equal((await reply(store, T0 + 20, { shareId: SHARE2 })).status, 404);
  assert.equal((await reply(store, T0 + 20, { inboxId: inboxN(9) })).status, 404);
  assert.equal((await reply(store, T0 + 10 + 180 * DAY)).status, 404);
  const closed = await created();
  await deliver(closed, T0 + 10);
  await prove(closed, T0 + 20, 'close');
  assert.equal((await reply(closed, T0 + 30)).status, 404);
});

test('replacing a delivery keeps its reply', async () => {
  const store = await created();
  await deliver(store, T0 + 10, { sealed: 'Zmlyc3Q' });
  await reply(store, T0 + 20);
  assert.equal((await deliver(store, T0 + 30, { sealed: 'c2Vjb25k' })).status, 200);
  assert.deepEqual((await deliveriesOf(store, T0 + 40))[0], { shareId: SHARE, readAt: null, reply: 'deleted', repliedAt: T0 + 20 });
});

test('the D1 store keeps a reply when the delivery is replaced', async (testContext) => {
  const store = await sqliteStore(testContext);
  assert.equal((await create(store, T0)).status, 201);
  await deliver(store, T0 + 10, { sealed: 'Zmlyc3Q' });
  assert.equal((await reply(store, T0 + 20, { at: T0 + 15 })).status, 204);
  await deliver(store, T0 + 30, { sealed: 'c2Vjb25k' });
  assert.deepEqual(await deliveriesOf(store, T0 + 40), [{ shareId: SHARE, readAt: null, reply: 'deleted', repliedAt: T0 + 15 }]);
  assert.equal((await reply(store, T0 + 50, { shareId: SHARE2 })).status, 404);
});

test('an inbox takes 30 replies a day', async () => {
  const store = await created();
  await deliver(store, T0 + 10);
  for (let n = 1; n <= 30; n += 1) assert.equal((await reply(store, T0 + 10 + n)).status, 204);
  assert.equal((await reply(store, T0 + 41)).status, 429);
  assert.equal((await reply(store, T0 + DAY)).status, 204);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { sha256Hex } from '../src/plan-links.js';
import { migratedRelayDatabase } from './relay-database.mjs';

const shareId = 's'.repeat(22);
const inboxId = 'i'.repeat(22);
const mailboxId = 'm'.repeat(22);
const token = 't'.repeat(43);
const proof = 'p'.repeat(43);
const code = 'test-relay-invite';
const day = 86_400;
const call = (db, path, { method = 'GET', body, headers } = {}) => worker.fetch(
  new Request(`https://relay.example/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  { DB: db },
);
const addInvite = async (db, codeValue, { createdAt, revokedAt = null, inboxLimit = null }) => {
  await db.prepare('INSERT INTO invites (code_hash, created_at, revoked_at, inbox_limit) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(codeValue), createdAt, revokedAt, inboxLimit).run();
};
const writeHeaders = { authorization: `Invite ${code}`, 'x-write-token': token };

test('summary routes show link metadata and an open empty mailbox without touching contents or expiry', async (context) => {
  const db = migratedRelayDatabase(context);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + day;
  await addInvite(db, code, { createdAt: now });
  assert.equal((await call(db, `p/${shareId}`, { method: 'PUT', headers: writeHeaders, body: { version: 4, expiresAt, sealed: 'cGxhbg' } })).status, 201);
  assert.equal((await call(db, `m/${mailboxId}`, { method: 'POST', headers: writeHeaders, body: { expiresAt } })).status, 200);

  const capability = await call(db, 'data');
  const checkedAt = Number(capability.headers.get('x-relay-now'));
  assert.ok(checkedAt >= now && checkedAt < expiresAt);
  assert.deepEqual(await capability.json(), { version: 1, deliveryDelete: true, managedMailbox: true });
  const link = await call(db, `data/p/${shareId}`);
  assert.equal(link.status, 200);
  assert.equal(link.headers.get('cache-control'), 'no-store');
  const metadata = await link.json();
  assert.deepEqual(metadata, { version: 4, expiresAt, updatedAt: metadata.updatedAt });
  assert.ok(metadata.updatedAt >= now && metadata.updatedAt < expiresAt);
  const openMailbox = await call(db, `data/m/${mailboxId}`);
  assert.deepEqual(await openMailbox.json(), { expiresAt, deviceCount: 0, lastReportAt: null });
  assert.equal((await call(db, `data/m/${'n'.repeat(22)}`)).status, 404);
  assert.equal((await call(db, 'data/p/bad-id')).status, 400);
  const latestLink = await call(db, `p/${shareId}`);
  assert.equal((await latestLink.json()).sealed, 'cGxhbg');
});

test('inbox summary needs the recipient proof and leaves an unread delivery unread', async (context) => {
  const db = migratedRelayDatabase(context);
  const now = Math.floor(Date.now() / 1000);
  await addInvite(db, code, { createdAt: now });
  assert.equal((await call(db, `r/${inboxId}`, { method: 'POST', headers: writeHeaders,
    body: { proofHash: await sha256Hex(proof), expiresAt: now + day, header: 'aGVhZGVy' },
  })).status, 201);
  assert.equal((await call(db, `r/${inboxId}/d/${shareId}`, { method: 'PUT', headers: writeHeaders, body: { sealed: 'ZGVsaXZlcnk' } })).status, 201);
  const creatorStatus = async () => (await (await call(db, 'r/status', { method: 'POST', body: { inboxes: [{ inboxId, writeToken: token }] } })).json()).inboxes[0];
  const before = await creatorStatus();
  const summary = (value) => call(db, `data/r/${inboxId}`, { method: 'POST', body: { proof: value } });

  assert.equal((await summary('z'.repeat(43))).status, 403);
  assert.equal((await summary('malformed')).status, 400);
  assert.deepEqual(await (await summary(proof)).json(), {
    acceptedAt: null, closedAt: null, lastDeliveryAt: before.expiresAt - 180 * day, expiresAt: before.expiresAt, deliveryCount: 1,
  });
  assert.equal(before.lastDeliveryAt, before.expiresAt - 180 * day);
  assert.equal(before.deliveries[0].readAt, null);
  assert.deepEqual(await creatorStatus(), before);

  assert.equal((await call(db, `r/${inboxId}/close`, { method: 'POST', body: { proof } })).status, 204);
  assert.equal((await call(db, `r/${inboxId}`)).status, 404);
  const closed = await (await summary(proof)).json();
  assert.ok(closed.closedAt >= now);
  assert.equal(closed.deliveryCount, 1);
});

test('invite summary only returns the provided code usage and distinguishes a revoked code', async (context) => {
  const db = migratedRelayDatabase(context);
  const now = Math.floor(Date.now() / 1000);
  await addInvite(db, code, { createdAt: now, inboxLimit: 7 });
  await addInvite(db, 'other', { createdAt: now });
  await addInvite(db, 'old', { createdAt: now - day, revokedAt: now - 1 });
  assert.equal((await call(db, `p/${shareId}`, { method: 'PUT', headers: writeHeaders, body: { version: 1, expiresAt: now + day, sealed: 'cGxhbg' } })).status, 201);
  const summary = (value) => call(db, 'data/invite', { headers: { authorization: `Invite ${value}` } });

  const usage = await (await summary(code)).json();
  assert.deepEqual(usage, {
    state: 'valid', dailyCreates: 1, dailyLimit: 10, resetAt: (Math.floor(now / day) + 1) * day,
    activeLinks: 1, linkLimit: 20, activeInboxes: 0, inboxLimit: 7,
  });
  const other = await (await summary('other')).json();
  assert.equal(other.dailyCreates, 0);
  assert.equal(other.activeLinks, 0);
  assert.equal(other.inboxLimit, 200);
  assert.deepEqual(await (await summary('old')).json(), { state: 'revoked', revokedAt: now - 1 });
  assert.equal((await summary('unknown')).status, 401);
  assert.deepEqual(await (await summary(code)).json(), usage);
});

test('only station operators can revoke one invite without deleting existing resources', async (context) => {
  const db = migratedRelayDatabase(context);
  const now = Math.floor(Date.now() / 1000);
  const adminToken = 'ea'.repeat(32);
  await addInvite(db, code, { createdAt: now });
  await addInvite(db, 'second', { createdAt: now });
  assert.equal((await call(db, `p/${shareId}`, { method: 'PUT', headers: writeHeaders, body: { version: 1, expiresAt: now + day, sealed: 'cGxhbg' } })).status, 201);

  const admin = (path = 'admin/invites', { authorization = `Bearer ${adminToken}`, method = 'GET' } = {}) =>
    worker.fetch(new Request(`https://relay.example/v1/data/${path}`, { method, headers: { authorization } }), { DB: db, RELAY_ADMIN_TOKEN: adminToken });
  assert.equal((await call(db, 'data/admin/invites')).status, 404);
  assert.equal((await admin(undefined, { authorization: `Invite ${code}` })).status, 401);
  assert.equal((await admin(undefined, { authorization: `Bearer ${'ab'.repeat(32)}` })).status, 401);

  const listing = await admin();
  assert.equal(listing.status, 200);
  assert.equal(listing.headers.get('cache-control'), 'no-store');
  const { invites, nextAfter } = await listing.json();
  assert.equal(nextAfter, null);
  assert.equal(invites.length, 2);
  const active = invites.find((row) => row.activeLinks === 1);
  assert.deepEqual(Object.keys(active).sort(), ['activeInboxes', 'activeLinks', 'createdAt', 'dailyCreates', 'id', 'inboxLimit', 'label', 'revokedAt']);
  assert.match(active.id, /^[a-f0-9]{32}$/);
  assert.notEqual(active.id, await sha256Hex(code));
  const path = `admin/invites/${active.id}/revoke`;
  assert.equal((await admin(path, { method: 'POST', authorization: `Invite ${code}` })).status, 401);
  const result = await (await admin(path, { method: 'POST' })).json();
  assert.ok(result.revokedAt >= now);
  assert.deepEqual(await (await admin(path, { method: 'POST' })).json(), result);
  assert.equal((await call(db, `p/${shareId}`)).status, 200);
  assert.deepEqual(await (await call(db, 'data/invite', { headers: writeHeaders })).json(), { state: 'revoked', revokedAt: result.revokedAt });
  const second = await call(db, 'data/invite', { headers: { authorization: 'Invite second' } });
  assert.equal((await second.json()).state, 'valid');
});

test('admin handles survive migration, pagination, and repeat revocation', async (context) => {
  const db = migratedRelayDatabase(context, (file, sqlite) => {
    if (file === '0007_invite_management_ids.sql') {
      sqlite.prepare('INSERT INTO invites (code_hash, label, created_at, revoked_at) VALUES (?, ?, ?, ?)')
        .run('previous-hash', 'Previously revoked', 100, 200);
    }
  });
  const token = 'ea'.repeat(32);
  const admin = (path, method = 'GET') => worker.fetch(new Request(`https://relay.example/v1/data/admin/${path}`, {
    method, headers: { authorization: `Bearer ${token}` },
  }), { DB: db, RELAY_ADMIN_TOKEN: token });

  const old = (await (await admin('invites')).json()).invites[0];
  assert.equal(old.label, 'Previously revoked');
  assert.match(old.id, /^[a-f0-9]{32}$/);
  assert.deepEqual(await (await admin(`invites/${old.id}/revoke`, 'POST')).json(), { revokedAt: 200 });
  assert.equal((await admin('invites/not-a-handle/revoke', 'POST')).status, 400);

  await Promise.all(Array.from({ length: 102 }, (_, index) => addInvite(db, `test-${index}`, { createdAt: 300 })));
  const first = await (await admin('invites')).json();
  const second = await (await admin(`invites?after=${first.nextAfter}`)).json();
  assert.equal(first.invites.length, 100);
  assert.equal(second.invites.length, 3);
  assert.equal(second.nextAfter, null);
  assert.equal(new Set([...first.invites, ...second.invites].map((row) => row.id)).size, 103);
});

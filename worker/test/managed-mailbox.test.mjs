import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';
import { migratedRelayDatabase } from './relay-database.mjs';

const day = 86_400;
const code = 'managed-mailbox-only-fixture';
const token = 'Y'.repeat(43);
const otherToken = 'Z'.repeat(43);
const slotId = 's'.repeat(11);
const deviceId = 'd'.repeat(11);
const state = { v: 1, kind: 'state', epoch: 1, seq: 0, n: 'bm9uY2U', c: 'c2VhbGVk' };
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

const setup = async (context) => {
  const db = migratedRelayDatabase(context);
  const now = Math.floor(Date.now() / 1000);
  await db.prepare('INSERT INTO invites (code_hash, created_at) VALUES (?, ?)').bind(hash(code), now).run();
  const id = (owner = token, timestamp = now) => `m2_${timestamp}_${hash(owner).slice(0, 32)}`;
  const call = (path, method = 'GET', body, headers) => worker.fetch(new Request(`https://relay.test${path}`,
    { method, body: body === undefined ? undefined : JSON.stringify(body), headers }), { DB: db });
  const open = (mailbox = id(), owner = token, expiresAt = now + day, invite = code) => call(
    `/v2/m/${mailbox}`, 'POST', { expiresAt }, { 'x-mailbox-owner': owner, authorization: `Invite ${invite}` });
  const report = (mailbox = id(), version = 'v2') => call(
    `/${version}/m/${mailbox}/${slotId}/${deviceId}`, 'POST', { expiresAt: now + 2 * day, items: [state] });
  const remove = (mailbox = id(), owner = token) => call(`/v2/m/${mailbox}`, 'DELETE', undefined, { 'x-mailbox-owner': owner });
  return { db, now, id, call, open, report, remove };
};

test('managed mailbox owner opens an empty mailbox and legacy and member clients cannot manage it', async (context) => {
  const { now, id, call, open, report, remove } = await setup(context);
  assert.equal((await call('/v1/data')).status, 200);
  assert.equal((await (await call('/v1/data')).json()).managedMailbox, true);
  assert.equal((await report()).status, 409);
  assert.equal((await open(id(), otherToken)).status, 403);
  assert.equal((await open(id(), token, now + day, 'unknown')).status, 401);
  assert.equal((await call(`/v1/m/${id()}`, 'POST', { expiresAt: now + day }, { authorization: `Invite ${code}` })).status, 400);
  assert.equal((await open()).status, 200);
  assert.deepEqual(await (await call(`/v1/data/m/${id()}`)).json(),
    { expiresAt: now + day, deviceCount: 0, lastReportAt: null });
  assert.equal((await report(id(), 'v1')).status, 400);
  assert.equal((await report()).status, 200);
  assert.equal((await remove(id(), otherToken)).status, 403);
  const read = await call(`/v2/m/${id()}`);
  assert.equal(read.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await read.json()).devices.map((device) => device.state), [state]);
  assert.equal((await (await call(`/v1/data/m/${id()}`)).json()).expiresAt, now + day);
  const legacy = 'l'.repeat(22);
  assert.equal((await call(`/v1/m/${legacy}`, 'POST', { expiresAt: now + day }, { authorization: `Invite ${code}` })).status, 200);
  assert.equal((await report(legacy, 'v1')).status, 200);
  assert.equal((await call(`/v2/m/${legacy}`, 'DELETE', undefined, { 'x-mailbox-owner': token })).status, 400);
});

test('managed removal is idempotent, touches only its mailbox and seals even a racing opening', async (context) => {
  const { db, now, id, call, open, report, remove } = await setup(context);
  const other = id(otherToken);
  assert.equal((await open(other, otherToken)).status, 200);
  assert.equal((await report(other)).status, 200);
  assert.equal((await open()).status, 200);
  assert.equal((await report()).status, 200);
  const removed = await remove();
  assert.equal(removed.status, 204);
  assert.equal(await removed.text(), '');
  assert.equal((await remove()).status, 204);
  assert.equal((await open(id(), token, now + 2 * day)).status, 410);
  assert.equal((await report()).status, 410);
  assert.equal((await call(`/v2/m/${id()}`)).status, 410);
  assert.equal((await call(`/v1/data/m/${id()}`)).status, 404);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM devices WHERE mailbox_id = ?').bind(id()).first()).count, 0);
  assert.equal((await (await call(`/v2/m/${other}`)).json()).devices.length, 1);

  const unconfirmed = id(token, now - day);
  assert.equal((await remove(unconfirmed)).status, 204);
  assert.equal((await open(unconfirmed)).status, 410);

  const race = id(token, now - 2 * day);
  const [opened, deleted] = await Promise.all([open(race), remove(race)]);
  assert.ok([200, 410].includes(opened.status));
  assert.equal(deleted.status, 204);
  assert.equal((await call(`/v2/m/${race}`)).status, 410);
});

test('a managed address cannot reopen after expiry and its marker is retained only during the opening window', async (context) => {
  const { db, now, id, open, remove } = await setup(context);
  assert.equal((await open(id(token, now + 301))).status, 400);
  assert.equal((await open(id(token, now - 60 * day))).status, 410);
  assert.equal((await open()).status, 200);
  await db.prepare('UPDATE mailboxes SET expires_at = ? WHERE mailbox_id = ?').bind(now - 1, id()).run();
  await worker.scheduled({}, { DB: db });
  assert.equal((await open()).status, 410);
  assert.equal((await db.prepare('SELECT opening_deadline FROM managed_mailbox_openings WHERE mailbox_id = ?').bind(id()).first()).opening_deadline,
    now + 60 * day);
  const expiredMarker = id(otherToken, now - 60 * day);
  await db.prepare('INSERT INTO managed_mailbox_openings (mailbox_id, opening_deadline) VALUES (?, ?)').bind(expiredMarker, now - 1).run();
  await worker.scheduled({}, { DB: db });
  assert.equal(await db.prepare('SELECT mailbox_id FROM managed_mailbox_openings WHERE mailbox_id = ?').bind(expiredMarker).first(), null);
  assert.equal((await remove(expiredMarker, otherToken)).status, 204);
  assert.equal(await db.prepare('SELECT mailbox_id FROM managed_mailbox_openings WHERE mailbox_id = ?').bind(expiredMarker).first(), null);
});

test('a reporter that already read the mailbox cannot write a device after owner deletion', async (context) => {
  const { db, id, open, remove, now } = await setup(context);
  assert.equal((await open()).status, 200);
  const racingDatabase = {
    ...db,
    batch: async (statements) => {
      assert.equal((await remove()).status, 204);
      return db.batch(statements);
    },
  };
  const request = new Request(`https://relay.test/v2/m/${id()}/${slotId}/${deviceId}`, {
    method: 'POST', body: JSON.stringify({ expiresAt: now + day, items: [state] }),
  });
  assert.equal((await worker.fetch(request, { DB: racingDatabase })).status, 410);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM devices WHERE mailbox_id = ?').bind(id()).first()).count, 0);
});

test('unopened mailbox retirements have bounded storage and never block removal of an open mailbox', async (context) => {
  const { db, now, id, open, remove } = await setup(context);
  assert.equal((await open()).status, 200);
  await db.prepare(`WITH RECURSIVE offsets(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM offsets WHERE i < 4096)
    INSERT INTO managed_mailbox_openings (mailbox_id, opening_deadline, preopening_retirement)
    SELECT 'unopened-fixture-' || i, ?, 1 FROM offsets`).bind(now + day).run();
  assert.equal((await remove(id(otherToken), otherToken)).status, 429);
  assert.equal((await remove()).status, 204);
  assert.equal((await open()).status, 410);
});

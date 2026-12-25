import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { sha256Hex } from '../src/plan-links.js';
import { migratedRelayDatabase } from './relay-database.mjs';

const defaultToken = 't'.repeat(43);
const code = 'local-retirement-fixture';
const first = 'a'.repeat(22);
const second = 'b'.repeat(22);
const share = 's'.repeat(22);

const setup = async (context) => {
  const db = migratedRelayDatabase(context);
  const now = Math.floor(Date.now() / 1000);
  await db.prepare('INSERT INTO invites (code_hash, created_at) VALUES (?, ?)').bind(await sha256Hex(code), now).run();
  const expiresAt = now + 86_400;
  const call = (path, method, body, { token = defaultToken, retire, database = db } = {}) => worker.fetch(
    new Request(`https://relay.test/v1/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'x-write-token': token, authorization: `Invite ${code}`, ...(retire ? { 'x-retire-delivery': 'true' } : {}) } }),
    { DB: database },
  );
  return { db, call, now, expiresAt };
};

test('deleting a plan link fences an upload that read the old row before removal', async (context) => {
  const { db, call, expiresAt } = await setup(context);
  const path = `p/${share}`;
  const sealed = 'cGxhbg';
  assert.equal((await call(path, 'PUT', { version: 1, sealed, expiresAt })).status, 201);
  const delayed = {
    ...db,
    prepare: (sql) => ({
      bind: (...args) => {
        const query = db.prepare(sql).bind(...args);
        if (!sql.startsWith('INSERT INTO plan_links (')) return query;
        const delayedWrite = (write) => async () => {
          assert.equal((await call(path, 'DELETE')).status, 204);
          return write();
        };
        return { ...query, first: delayedWrite(query.first), run: delayedWrite(query.run) };
      },
    }),
  };
  assert.equal((await call(path, 'PUT', { version: 2, sealed, expiresAt }, { database: delayed })).status, 410);
  assert.equal((await call(path, 'GET')).status, 404);
  assert.equal((await call(path, 'DELETE')).status, 204);
  assert.equal((await call(path, 'PUT', { version: 1, sealed, expiresAt })).status, 410);
});

test('plan deletion retires a delivery only in the target inbox while an ordinary withdrawal can be sent again', async (context) => {
  const { call, expiresAt } = await setup(context);
  const createBody = { proofHash: await sha256Hex('p'.repeat(43)), header: 'aGVhZGVy', expiresAt };
  const delivery = (inbox, id = share) => `r/${inbox}/d/${id}`;
  assert.equal((await call(`r/${first}`, 'POST', createBody)).status, 201);
  assert.equal((await call(`r/${second}`, 'POST', createBody)).status, 201);
  const body = { sealed: 'cGxhbg' };
  assert.equal((await call(delivery(first), 'PUT', body)).status, 201);
  assert.equal((await call(delivery(first), 'DELETE')).status, 204);
  assert.equal((await call(delivery(first), 'PUT', body)).status, 201);
  assert.equal((await call(delivery(second), 'PUT', body)).status, 201);
  assert.equal((await call(delivery(first), 'DELETE', undefined, { token: 'q'.repeat(43), retire: true })).status, 403);
  assert.equal((await call(delivery(first), 'DELETE', undefined, { retire: true })).status, 204);
  assert.equal((await call(delivery(first), 'PUT', body)).status, 410);
  assert.equal((await call(delivery(second), 'PUT', body)).status, 200);
  assert.equal((await call(delivery(first, second), 'PUT', body)).status, 201);
});

test('revocation committed before a link or delivery commits prevents the final write', async (context) => {
  const { db, call, now, expiresAt } = await setup(context);
  const hash = await sha256Hex(code);
  const revoke = () => db.prepare('UPDATE invites SET revoked_at = ? WHERE code_hash = ?').bind(now, hash).run();
  const interruptLink = {
    ...db,
    prepare: (sql) => ({
      bind: (...args) => {
        const query = db.prepare(sql).bind(...args);
        return sql.startsWith('INSERT INTO plan_links (') ? {
          ...query, first: async () => { await revoke(); return query.first(); },
        } : query;
      },
    }),
  };
  assert.equal((await call(`p/${share}`, 'PUT', { version: 1, sealed: 'cGxhbg', expiresAt }, { database: interruptLink })).status, 401);
  assert.equal((await call(`p/${share}`, 'GET')).status, 404);

  await db.prepare('UPDATE invites SET revoked_at = NULL WHERE code_hash = ?').bind(hash).run();
  assert.equal((await call(`r/${first}`, 'POST', { proofHash: await sha256Hex('p'.repeat(43)), header: 'aGVhZGVy', expiresAt })).status, 201);
  const interruptDelivery = { ...db, batch: async (statements) => { await revoke(); return db.batch(statements); } };
  assert.equal((await call(`r/${first}/d/${share}`, 'PUT', { sealed: 'cGxhbg' }, { database: interruptDelivery })).status, 401);
  assert.deepEqual((await (await call(`r/${first}`, 'GET')).json()).deliveries, []);
});

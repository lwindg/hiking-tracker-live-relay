// pairing-v1 §4–5: sealed inboxes, one per pairing of a plan's creator with a person on their people list. The relay
// never sees the key; it keeps only hashes of the invite code, the write token and the proof. Kept free of Cloudflare
// APIs except in d1PairingStore, so the rules run under node --test.
import { sha256Hex } from './plan-links.js';

const DAY_SECONDS = 86_400;

export const PAIRING_LIMITS = Object.freeze({
  sealedChars: 16_384,
  defaultInboxesPerInvite: 200,
  maxLifetimeSeconds: 180 * DAY_SECONDS,
  deliveriesPerInboxDay: 30,
  repliesPerInboxDay: 30,
  readsPerInboxDay: 1_000,
  statusInboxes: 200,
  statusPerInboxDay: 1_000,
});

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const isBase64Url = (text, bytes) =>
  typeof text === 'string' && BASE64URL.test(text) && text.length % 4 !== 1 &&
  (bytes === undefined || text.length === Math.ceil((bytes * 4) / 3));
const isId = (text) => isBase64Url(text, 16);
const isSecret = (text) => isBase64Url(text, 32);

const json = (status, body) => ({ status, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const refuse = (status) => json(status, { error: status });
const done = () => ({ status: 204, body: null, headers: {} });

const parse = (text) => {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
};

const validInvite = async (store, hash) => {
  const invite = await store.invite(hash);
  return invite !== null && invite.revokedAt === null ? invite : null;
};

const sealedStatus = (sealed) => {
  if (typeof sealed === 'string' && sealed.length > PAIRING_LIMITS.sealedChars) return 413;
  return typeof sealed !== 'string' || sealed.length === 0 || !isBase64Url(sealed) ? 400 : null;
};

const create = async (store, now, { inboxId, invite, token, text }) => {
  if (!isId(inboxId) || !isSecret(token)) return refuse(400);
  const post = parse(text);
  if (post === null || !Number.isInteger(post.expiresAt) || typeof post.proofHash !== 'string' || !HEX64.test(post.proofHash)) return refuse(400);
  const sealed = sealedStatus(post.header);
  if (sealed !== null) return refuse(sealed);
  if (post.expiresAt <= now) return refuse(410);
  if (typeof invite !== 'string' || invite.length === 0) return refuse(401);
  const inviteHash = await sha256Hex(invite);
  const known = await validInvite(store, inviteHash);
  if (known === null) return refuse(401);
  const existing = await store.inbox(inboxId);
  if (existing !== null && existing.expiresAt > now) return refuse(409);
  const limit = known.inboxLimit ?? PAIRING_LIMITS.defaultInboxesPerInvite;
  if ((await store.liveInboxes(inviteHash, now)) >= limit) return json(429, { error: 'inbox_limit', limit });
  if (existing !== null) await store.removeInbox(inboxId);
  const created = await store.saveInbox({
    inboxId, inviteHash, tokenHash: await sha256Hex(token), proofHash: post.proofHash, header: post.header,
    // The app asks for the longest life by its own clock; one a little ahead of the relay's still gets it.
    createdAt: now, acceptedAt: null, closedAt: null, lastDeliveryAt: null, expiresAt: Math.min(post.expiresAt, now + PAIRING_LIMITS.maxLifetimeSeconds),
  });
  if (!created) return refuse((await validInvite(store, inviteHash)) === null ? 401 : 409);
  return json(201, {});
};

const proven = async (store, now, { inboxId, text }) => {
  if (!isId(inboxId)) return { refusal: refuse(400) };
  const post = parse(text);
  if (post === null || !isSecret(post.proof)) return { refusal: refuse(400) };
  return provenWith(store, now, inboxId, post);
};

const provenWith = async (store, now, inboxId, post) => {
  const inbox = await store.inbox(inboxId);
  if (inbox === null || inbox.expiresAt <= now) return { refusal: refuse(404) };
  if ((await sha256Hex(post.proof)) !== inbox.proofHash) return { refusal: refuse(403) };
  return { inbox, post };
};

const mark = (field) => async (store, now, request) => {
  const { inbox, refusal } = await proven(store, now, request);
  if (refusal) return refusal;
  if (inbox[field] === null) await store.markInbox(inbox, field, now);
  return done();
};

const dayOf = (now) => Math.floor(now / DAY_SECONDS);

const liveInbox = async (store, inboxId, now) => {
  const inbox = await store.inbox(inboxId);
  return inbox !== null && inbox.expiresAt > now && inbox.closedAt === null ? inbox : null;
};

const deliver = async (store, now, { inboxId, shareId, invite, token, text }) => {
  if (!isId(inboxId) || !isId(shareId) || !isSecret(token)) return refuse(400);
  const post = parse(text);
  if (post === null) return refuse(400);
  const sealed = sealedStatus(post.sealed);
  if (sealed !== null) return refuse(sealed);
  if (typeof invite !== 'string' || invite.length === 0) return refuse(401);
  const inviteHash = await sha256Hex(invite);
  if ((await validInvite(store, inviteHash)) === null) return refuse(401);
  const inbox = await liveInbox(store, inboxId, now);
  if (inbox === null) return refuse(404);
  if (inbox.tokenHash !== (await sha256Hex(token))) return refuse(403);
  if ((await validInvite(store, inbox.inviteHash)) === null) return refuse(401);
  if ((await store.bump(`pair-deliver:${inboxId}`, dayOf(now))) > PAIRING_LIMITS.deliveriesPerInboxDay) return refuse(429);
  const replaced = (await store.deliveriesOf(inboxId)).some((row) => row.shareId === shareId);
  const saved = await store.saveDelivery({ inboxId, shareId, sealed: post.sealed, createdAt: now, readAt: null }, inbox, inviteHash);
  if (!saved) {
    if ((await validInvite(store, inviteHash)) === null || (await validInvite(store, inbox.inviteHash)) === null) return refuse(401);
    return refuse(410);
  }
  return json(replaced ? 200 : 201, {});
};

const REPLIES = new Set(['deleted', 'joined']);

// pairing-v1 §4.1: the recipient says it deleted or joined again the plan a delivery brought.
const reply = async (store, now, { inboxId, shareId, text }) => {
  if (!isId(inboxId) || !isId(shareId)) return refuse(400);
  const post = parse(text);
  if (post === null || !isSecret(post.proof) || !REPLIES.has(post.reply) || !Number.isInteger(post.at) || post.at < 0) return refuse(400);
  const inbox = await liveInbox(store, inboxId, now);
  if (inbox === null) return refuse(404);
  const { refusal } = await provenWith(store, now, inboxId, post);
  if (refusal) return refusal;
  if (!(await store.deliveriesOf(inboxId)).some((row) => row.shareId === shareId)) return refuse(404);
  if ((await store.bump(`pair-reply:${inboxId}`, dayOf(now))) > PAIRING_LIMITS.repliesPerInboxDay) return refuse(429);
  await store.saveReply(inboxId, shareId, post.reply, Math.min(post.at, now));
  return done();
};

const read = async (store, now, { inboxId }) => {
  if (!isId(inboxId)) return refuse(400);
  const inbox = await liveInbox(store, inboxId, now);
  if (inbox === null) return refuse(404);
  if ((await store.bump(`pair-read:${inboxId}`, dayOf(now))) > PAIRING_LIMITS.readsPerInboxDay) return refuse(429);
  const deliveries = await store.deliveriesOf(inboxId);
  const unread = deliveries.filter((row) => row.readAt === null);
  if (unread.length > 0) await store.markRead(inboxId, unread, now);
  return json(200, {
    header: inbox.header,
    deliveries: deliveries.map((row) => ({ shareId: row.shareId, sealed: row.sealed, createdAt: row.createdAt })),
  });
};

const describe = async (store, now, { inboxId, writeToken }) => {
  const inbox = await store.inbox(inboxId);
  if (inbox === null || inbox.expiresAt <= now || inbox.tokenHash !== (await sha256Hex(writeToken))) return { inboxId, state: 'gone' };
  const deliveries = (await store.deliveriesOf(inboxId)).map((row) => ({
    shareId: row.shareId, readAt: row.readAt, reply: row.reply ?? null, repliedAt: row.repliedAt ?? null,
  }));
  return { inboxId, state: 'live', acceptedAt: inbox.acceptedAt, closedAt: inbox.closedAt, expiresAt: inbox.expiresAt, lastDeliveryAt: inbox.lastDeliveryAt, deliveries };
};

const status = async (store, now, { text }) => {
  const post = parse(text);
  const entries = post?.inboxes;
  if (!Array.isArray(entries) || entries.length > PAIRING_LIMITS.statusInboxes) return refuse(400);
  if (!entries.every((entry) => entry !== null && typeof entry === 'object' && isId(entry.inboxId) && isSecret(entry.writeToken))) return refuse(400);
  const counts = await Promise.all(entries.map((entry) => store.bump(`pair-status:${entry.inboxId}`, dayOf(now))));
  if (counts.some((count) => count > PAIRING_LIMITS.statusPerInboxDay)) return refuse(429);
  return json(200, { inboxes: await Promise.all(entries.map((entry) => describe(store, now, entry))) });
};

const remove = async (store, now, { inboxId, token }) => {
  if (!isId(inboxId) || !isSecret(token)) return refuse(400);
  const inbox = await store.inbox(inboxId);
  if (inbox === null) return refuse(404);
  if (inbox.tokenHash !== (await sha256Hex(token)) && inbox.expiresAt > now) return refuse(403);
  await store.removeInbox(inboxId);
  return done();
};

const deleteDelivery = async (store, now, { inboxId, shareId, token, retireDelivery }) => {
  if (!isId(inboxId) || !isId(shareId) || !isSecret(token)) return refuse(400);
  return (await store.removeDelivery(inboxId, shareId, await sha256Hex(token), retireDelivery, now)) ? done() : refuse(403);
};

const ACTIONS = {
  create,
  deliver,
  reply,
  read,
  status,
  delete: remove,
  deleteDelivery,
  accept: mark('acceptedAt'),
  close: mark('closedAt'),
};

/** request: { action, inboxId?, shareId?, invite?, token?, text? }; answers { status, body (string or null), headers }. */
export const servePairing = async ({ store, now }, request) => {
  const action = ACTIONS[request.action];
  return action === undefined ? refuse(405) : action(store, now, request);
};

export const sweepPairing = (store, now) => store.sweep(now, dayOf(now));

const inboxRow = (row) => (row === null ? null : {
  inboxId: row.inbox_id, inviteHash: row.invite_hash, tokenHash: row.token_hash, proofHash: row.proof_hash, header: row.header,
  createdAt: row.created_at, acceptedAt: row.accepted_at, closedAt: row.closed_at, lastDeliveryAt: row.last_delivery_at,
  expiresAt: row.expires_at,
});

export const d1PairingStore = (db) => ({
  invite: async (hash) => {
    const row = await db.prepare('SELECT revoked_at, inbox_limit FROM invites WHERE code_hash = ?').bind(hash).first();
    return row === null ? null : { revokedAt: row.revoked_at, inboxLimit: row.inbox_limit };
  },
  inbox: async (inboxId) => inboxRow(await db.prepare(`SELECT inbox_id, invite_hash, token_hash, proof_hash, header, created_at, accepted_at,
      closed_at, last_delivery_at, expires_at FROM pair_inboxes WHERE inbox_id = ?`).bind(inboxId).first()),
  liveInboxes: async (inviteHash, now) => (await db.prepare(
    'SELECT COUNT(*) AS count FROM pair_inboxes WHERE invite_hash = ? AND expires_at > ? AND closed_at IS NULL',
  ).bind(inviteHash, now).first()).count,
  saveInbox: async (row) => (await db.prepare(`INSERT INTO pair_inboxes (inbox_id, invite_hash, token_hash, proof_hash, header, created_at,
      accepted_at, closed_at, last_delivery_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL)
    ON CONFLICT (inbox_id) DO NOTHING RETURNING inbox_id`)
    .bind(row.inboxId, row.inviteHash, row.tokenHash, row.proofHash, row.header, row.createdAt, row.acceptedAt,
      row.closedAt, row.lastDeliveryAt, row.expiresAt, row.inviteHash).first()) !== null,
  markInbox: async (inbox, field, now) => {
    const column = field === 'acceptedAt' ? 'accepted_at' : 'closed_at';
    await db.prepare(`UPDATE pair_inboxes SET ${column} = ?
      WHERE inbox_id = ? AND proof_hash = ? AND token_hash = ? AND expires_at > ? AND ${column} IS NULL`)
      .bind(now, inbox.inboxId, inbox.proofHash, inbox.tokenHash, now).run();
  },
  deliveriesOf: async (inboxId) => (await db.prepare(
    'SELECT share_id, sealed, created_at, read_at, reply, replied_at FROM pair_deliveries WHERE inbox_id = ? ORDER BY created_at, share_id',
  ).bind(inboxId).all()).results.map((row) => ({
    inboxId, shareId: row.share_id, sealed: row.sealed, createdAt: row.created_at, readAt: row.read_at, reply: row.reply,
    repliedAt: row.replied_at,
  })),
  saveDelivery: async (row, inbox, inviteHash) => {
    const [saved] = await db.batch([
      db.prepare(`INSERT INTO pair_deliveries (inbox_id, share_id, sealed, created_at, read_at)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM pair_inboxes
          WHERE inbox_id = ? AND token_hash = ? AND invite_hash = ? AND expires_at > ? AND closed_at IS NULL)
        AND EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL)
        AND EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM retired_pair_deliveries WHERE inbox_id = ? AND share_id = ? AND token_hash = ? AND expires_at > ?)
        ON CONFLICT (inbox_id, share_id) DO UPDATE SET sealed = excluded.sealed, created_at = excluded.created_at, read_at = excluded.read_at
        RETURNING share_id`).bind(row.inboxId, row.shareId, row.sealed, row.createdAt, row.readAt,
        row.inboxId, inbox.tokenHash, inbox.inviteHash, row.createdAt, inbox.inviteHash, inviteHash,
        row.inboxId, row.shareId, inbox.tokenHash, row.createdAt),
      db.prepare(`UPDATE pair_inboxes SET last_delivery_at = MAX(COALESCE(last_delivery_at, 0), ?), expires_at = MAX(expires_at, ?)
        WHERE inbox_id = ? AND token_hash = ? AND closed_at IS NULL AND expires_at > ?
          AND EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL)
          AND EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL)
          AND EXISTS (SELECT 1 FROM pair_deliveries WHERE inbox_id = ? AND share_id = ? AND created_at = ? AND sealed = ?)`)
        .bind(row.createdAt, row.createdAt + PAIRING_LIMITS.maxLifetimeSeconds, row.inboxId, inbox.tokenHash, row.createdAt, inbox.inviteHash, inviteHash,
          row.inboxId, row.shareId, row.createdAt, row.sealed),
    ]);
    return saved.results.length > 0;
  },
  saveReply: async (inboxId, shareId, value, repliedAt) => {
    await db.prepare('UPDATE pair_deliveries SET reply = ?, replied_at = ? WHERE inbox_id = ? AND share_id = ?')
      .bind(value, repliedAt, inboxId, shareId).run();
  },
  markRead: async (inboxId, unread, now) => {
    await db.batch(unread.map(({ shareId, sealed }) => db.prepare(
      'UPDATE pair_deliveries SET read_at = ? WHERE inbox_id = ? AND share_id = ? AND sealed = ? AND read_at IS NULL',
    ).bind(now, inboxId, shareId, sealed)));
  },
  removeDelivery: async (inboxId, shareId, tokenHash, retire, now) => {
    const fence = retire ? [db.prepare(`INSERT INTO retired_pair_deliveries (inbox_id, share_id, token_hash, expires_at)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM pair_inboxes WHERE inbox_id = ? AND token_hash = ?)
      ON CONFLICT (inbox_id, share_id, token_hash) DO NOTHING`)
      .bind(inboxId, shareId, tokenHash, now + PAIRING_LIMITS.maxLifetimeSeconds, inboxId, tokenHash)] : [];
    const [inbox] = await db.batch([
      db.prepare('SELECT token_hash FROM pair_inboxes WHERE inbox_id = ?').bind(inboxId),
      ...fence,
      db.prepare(`DELETE FROM pair_deliveries WHERE inbox_id = ? AND share_id = ?
        AND EXISTS (SELECT 1 FROM pair_inboxes WHERE inbox_id = ? AND token_hash = ?)`).bind(inboxId, shareId, inboxId, tokenHash),
    ]);
    return inbox.results.length === 0 || inbox.results[0].token_hash === tokenHash;
  },
  removeInbox: async (inboxId) => {
    await db.batch([
      db.prepare('DELETE FROM pair_deliveries WHERE inbox_id = ?').bind(inboxId),
      db.prepare('DELETE FROM pair_inboxes WHERE inbox_id = ?').bind(inboxId),
    ]);
  },
  bump: async (key, day) => (await db.prepare(`INSERT INTO plan_link_counters (key, day, count) VALUES (?, ?, 1)
      ON CONFLICT (key) DO UPDATE SET count = CASE WHEN plan_link_counters.day = excluded.day THEN plan_link_counters.count + 1 ELSE 1 END,
      day = excluded.day RETURNING count`).bind(key, day).first()).count,
  sweep: async (now) => {
    await db.batch([
      db.prepare('DELETE FROM pair_deliveries WHERE inbox_id IN (SELECT inbox_id FROM pair_inboxes WHERE expires_at <= ?)').bind(now),
      db.prepare('DELETE FROM pair_inboxes WHERE expires_at <= ?').bind(now),
      db.prepare('DELETE FROM retired_pair_deliveries WHERE expires_at <= ?').bind(now),
    ]);
  },
});

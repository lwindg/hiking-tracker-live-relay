import { managedMailboxAddress } from './managed-mailboxes.js';
import { hasInviteAdmin, serveInviteAdmin } from './invite-admin.js';
import { PAIRING_LIMITS } from './pairing.js';
import { PLAN_LINK_LIMITS, sha256Hex } from './plan-links.js';
import { isBase64Url, isMailboxId } from './protocol.js';

const DAY_SECONDS = 86_400;
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const refuse = (status) => answer(status, { error: status });

const linkStatus = async (db, id, now) => {
  const row = await db.prepare(`SELECT version, updated_at AS updatedAt, expires_at AS expiresAt FROM plan_links
    WHERE share_id = ? AND expires_at > ?`).bind(id, now).first();
  return row === null ? refuse(404) : answer(200, row);
};

const mailboxStatus = async (db, id, now) => {
  const row = await db.prepare(`SELECT m.expires_at AS expiresAt, COUNT(d.device_id) AS deviceCount, MAX(d.received_at) AS lastReportAt
    FROM mailboxes m LEFT JOIN devices d ON d.mailbox_id = m.mailbox_id
    WHERE m.mailbox_id = ? AND m.expires_at > ? GROUP BY m.mailbox_id, m.expires_at`).bind(id, now).first();
  return row === null ? refuse(404) : answer(200, row);
};

const readProof = async (request) => {
  try {
    const text = await request.text();
    return text.length <= 256 ? JSON.parse(text)?.proof : null;
  } catch {
    return null;
  }
};

const inboxStatus = async (db, id, now, request) => {
  const proof = await readProof(request);
  if (!isBase64Url(proof, 32)) return refuse(400);
  const hash = await sha256Hex(proof);
  const row = await db.prepare(`SELECT i.proof_hash = ? AS authorized, i.accepted_at AS acceptedAt, i.closed_at AS closedAt,
    i.last_delivery_at AS lastDeliveryAt, i.expires_at AS expiresAt,
    (SELECT COUNT(*) FROM pair_deliveries d WHERE d.inbox_id = i.inbox_id) AS deliveryCount
    FROM pair_inboxes i WHERE i.inbox_id = ? AND i.expires_at > ?`).bind(hash, id, now).first();
  if (row === null) return refuse(404);
  const { authorized, ...summary } = row;
  return authorized ? answer(200, summary) : refuse(403);
};

const inviteStatus = async (db, code, now) => {
  if (!code) return refuse(401);
  const hash = await sha256Hex(code);
  const day = Math.floor(now / DAY_SECONDS);
  const row = await db.prepare(`SELECT i.revoked_at AS revokedAt, i.inbox_limit AS inboxLimit,
    (SELECT count FROM plan_link_counters WHERE key = ? AND day = ?) AS dailyCreates,
    (SELECT COUNT(*) FROM plan_links p WHERE p.invite_hash = i.code_hash AND p.expires_at > ?) AS activeLinks,
    (SELECT COUNT(*) FROM pair_inboxes r WHERE r.invite_hash = i.code_hash AND r.expires_at > ? AND r.closed_at IS NULL) AS activeInboxes
    FROM invites i WHERE i.code_hash = ?`).bind(`create:${hash}`, day, now, now, hash).first();
  if (row === null) return refuse(401);
  if (row.revokedAt !== null) return answer(200, { state: 'revoked', revokedAt: row.revokedAt });
  return answer(200, {
    state: 'valid',
    dailyCreates: Math.min(row.dailyCreates ?? 0, PLAN_LINK_LIMITS.createsPerInviteDay),
    dailyLimit: PLAN_LINK_LIMITS.createsPerInviteDay,
    resetAt: (day + 1) * DAY_SECONDS,
    activeLinks: row.activeLinks,
    linkLimit: PLAN_LINK_LIMITS.activeLinksPerInvite,
    activeInboxes: row.activeInboxes,
    inboxLimit: row.inboxLimit ?? PAIRING_LIMITS.defaultInboxesPerInvite,
  });
};

export const relayData = (db, request, parts, now, invite, adminToken) => {
  const [, , kind, id] = parts;
  if (request.method === 'GET' && parts.length === 2) {
    return answer(200, { version: 1, deliveryDelete: true, managedMailbox: true, ...(hasInviteAdmin(adminToken) ? { inviteAdmin: true } : {}) });
  }
  if (kind === 'admin') return serveInviteAdmin(db, request, parts, now, adminToken);
  if (request.method === 'GET' && parts.length === 3 && kind === 'invite') return inviteStatus(db, invite, now);
  if (parts.length !== 4) return refuse(404);
  if (request.method === 'POST' && kind === 'r') return isMailboxId(id) ? inboxStatus(db, id, now, request) : refuse(400);
  if (request.method === 'GET' && kind === 'p') return isMailboxId(id) ? linkStatus(db, id, now) : refuse(400);
  if (request.method === 'GET' && kind === 'm') return isMailboxId(id) || managedMailboxAddress(id) ? mailboxStatus(db, id, now) : refuse(400);
  return refuse(404);
};

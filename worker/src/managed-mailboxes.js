import { sha256Hex } from './plan-links.js';
import { clampExpiry, isBase64Url, LIMITS } from './protocol.js';

const ADDRESS = /^m2_([1-9][0-9]{0,9})_([a-f0-9]{32})$/;
const MAX_FUTURE_SECONDS = 300;
const MAX_PREOPENING_RETIREMENTS = 4_096;
const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };

export const managedMailboxAddress = (id) => {
  const match = ADDRESS.exec(id);
  return match && { issuedAt: Number(match[1]), fingerprint: match[2] };
};

export const managedMailboxResponse = (status, body = { error: status }) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers });

export const managedMailboxMissing = (id, now, used) =>
  used || managedMailboxAddress(id).issuedAt + LIMITS.maxLifetimeSeconds <= now ? 410 : 409;

const retireMailbox = async (db, id, deadline, now) => {
  const [, , , sealed] = await db.batch([
    db.prepare(`INSERT INTO managed_mailbox_openings (mailbox_id, opening_deadline, preopening_retirement)
      SELECT ?, ?, 1 WHERE ? > MAX(?, unixepoch())
      AND (SELECT COUNT(*) FROM (SELECT 1 FROM managed_mailbox_openings
        WHERE preopening_retirement = 1 AND opening_deadline > MAX(?, unixepoch()) LIMIT ?)) < ?
      ON CONFLICT (mailbox_id) DO NOTHING`).bind(id, deadline, deadline, now, now, MAX_PREOPENING_RETIREMENTS, MAX_PREOPENING_RETIREMENTS),
    db.prepare('DELETE FROM devices WHERE mailbox_id = ?').bind(id),
    db.prepare('DELETE FROM mailboxes WHERE mailbox_id = ?').bind(id),
    db.prepare(`SELECT ? <= MAX(?, unixepoch())
      OR EXISTS (SELECT 1 FROM managed_mailbox_openings WHERE mailbox_id = ?) AS retired`).bind(deadline, now, id),
  ]);
  return managedMailboxResponse(sealed.results[0].retired ? 204 : 429);
};

const readExpiry = async (request) => {
  try {
    const body = await request.json();
    return Number.isSafeInteger(body?.expiresAt) ? body.expiresAt : null;
  } catch {
    return null;
  }
};

export const manageMailbox = async (db, request, id, now, invite) => {
  const address = managedMailboxAddress(id);
  if (!address || address.issuedAt > now + MAX_FUTURE_SECONDS) return managedMailboxResponse(400);
  const owner = request.headers.get('x-mailbox-owner');
  if (!isBase64Url(owner, 32) || (await sha256Hex(owner)).slice(0, 32) !== address.fingerprint) {
    return managedMailboxResponse(403);
  }
  const deadline = address.issuedAt + LIMITS.maxLifetimeSeconds;
  if (request.method === 'DELETE') return retireMailbox(db, id, deadline, now);
  const requested = await readExpiry(request);
  if (requested === null) return managedMailboxResponse(400);
  if (requested <= now) return managedMailboxResponse(410);
  if (!invite) return managedMailboxResponse(401);
  const inviteHash = await sha256Hex(invite);
  const [authorized, opened] = await db.batch([
    db.prepare('SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL').bind(inviteHash),
    db.prepare(`INSERT INTO mailboxes (mailbox_id, expires_at)
      SELECT ?, ? WHERE ? > MAX(?, unixepoch()) AND EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL)
      AND (EXISTS (SELECT 1 FROM mailboxes WHERE mailbox_id = ? AND expires_at > MAX(?, unixepoch()))
        OR (? > MAX(?, unixepoch()) AND NOT EXISTS (SELECT 1 FROM managed_mailbox_openings WHERE mailbox_id = ?)))
      ON CONFLICT (mailbox_id) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)
      WHERE expires_at > MAX(?, unixepoch()) RETURNING expires_at AS expiresAt`)
      .bind(id, clampExpiry(requested, now), requested, now, inviteHash, id, now, deadline, now, id, now),
    db.prepare(`INSERT INTO managed_mailbox_openings (mailbox_id, opening_deadline)
      SELECT ?, ? WHERE ? > MAX(?, unixepoch())
      AND EXISTS (SELECT 1 FROM mailboxes WHERE mailbox_id = ? AND expires_at > MAX(?, unixepoch()))
      ON CONFLICT (mailbox_id) DO NOTHING`).bind(id, deadline, deadline, now, id, now),
  ]);
  if (authorized.results.length === 0) return managedMailboxResponse(401);
  return opened.results.length === 0 ? managedMailboxResponse(410) : managedMailboxResponse(200, opened.results[0]);
};

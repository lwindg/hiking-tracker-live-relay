import { PAIRING_LIMITS } from './pairing.js';
import { PLAN_LINK_LIMITS } from './plan-links.js';

const TOKEN = /^[0-9a-f]{64}$/;
const HANDLE = /^[0-9a-f]{32}$/;
const PAGE_SIZE = 100;
const DAY_SECONDS = 86_400;
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const encoder = new TextEncoder();
const keyCheck = encoder.encode('hiking-tracker relay operator authentication v1');
const algorithm = { name: 'HMAC', hash: 'SHA-256' };
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const refuse = (status) => answer(status, { error: status });

export const hasInviteAdmin = (token) => typeof token === 'string' && TOKEN.test(token);

const authorized = async (expected, auth) => {
  const supplied = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!hasInviteAdmin(supplied)) return false;
  const [signer, verifier] = await Promise.all([
    crypto.subtle.importKey('raw', encoder.encode(expected), algorithm, false, ['sign']),
    crypto.subtle.importKey('raw', encoder.encode(supplied), algorithm, false, ['verify']),
  ]);
  const tag = await crypto.subtle.sign('HMAC', signer, keyCheck);
  return crypto.subtle.verify('HMAC', verifier, tag, keyCheck);
};

const list = async (db, now, after) => {
  if (after !== '' && !HANDLE.test(after)) return refuse(400);
  const { results } = await db.prepare(`SELECT i.management_id AS id, i.label, i.created_at AS createdAt,
    i.revoked_at AS revokedAt, COALESCE(i.inbox_limit, ?) AS inboxLimit,
    MIN(COALESCE((SELECT c.count FROM plan_link_counters c WHERE c.key = 'create:' || i.code_hash AND c.day = ?), 0), ?) AS dailyCreates,
    (SELECT COUNT(*) FROM plan_links p WHERE p.invite_hash = i.code_hash AND p.expires_at > ?) AS activeLinks,
    (SELECT COUNT(*) FROM pair_inboxes r WHERE r.invite_hash = i.code_hash AND r.expires_at > ? AND r.closed_at IS NULL) AS activeInboxes
    FROM invites i WHERE i.management_id > ? ORDER BY i.management_id LIMIT ?`)
    .bind(PAIRING_LIMITS.defaultInboxesPerInvite, Math.floor(now / DAY_SECONDS), PLAN_LINK_LIMITS.createsPerInviteDay,
      now, now, after, PAGE_SIZE + 1).all();
  const invites = results.slice(0, PAGE_SIZE);
  return answer(200, { invites, nextAfter: results.length > PAGE_SIZE ? invites.at(-1).id : null });
};

const revoke = async (db, now, id) => {
  if (!HANDLE.test(id)) return refuse(400);
  const row = await db.prepare(`UPDATE invites SET revoked_at = COALESCE(revoked_at, ?) WHERE management_id = ?
    RETURNING revoked_at AS revokedAt`).bind(now, id).first();
  return row === null ? refuse(404) : answer(200, row);
};

export const serveInviteAdmin = async (db, request, parts, now, token) => {
  if (!hasInviteAdmin(token)) return refuse(404);
  if (!(await authorized(token, request.headers.get('authorization')))) return refuse(401);
  if (parts[3] !== 'invites') return refuse(404);
  if (request.method === 'GET' && parts.length === 4) return list(db, now, new URL(request.url).searchParams.get('after') ?? '');
  if (request.method === 'POST' && parts.length === 6 && parts[5] === 'revoke') return revoke(db, now, parts[4]);
  return refuse(404);
};

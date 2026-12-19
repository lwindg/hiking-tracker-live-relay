// Hiking Tracker live report relay, live-report-v1 §5. Stores sealed envelopes under random ids and never decrypts.
import { LIMITS, clampExpiry, emptyDevice, isMailboxId, isShortId, merge, readPost, sortedChunks, tooLarge } from './protocol.js';
import { d1WeatherStore, serveTownshipWeather, serveWeather } from './weather.js';
import { d1RainMapStore, serveRainMap } from './rain-map.js';
import { acceptsInvite, d1PlanLinkStore, landingPage, servePlanLink, sweepPlanLinks } from './plan-links.js';
import { d1PairingStore, servePairing, sweepPairing } from './pairing.js';

const CWA_BASE = 'https://opendata.cwa.gov.tw';

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const refuse = (status) => json(status, { error: status });

const nowSeconds = () => Math.floor(Date.now() / 1000);

// plan-link-v1 §3 and FR-PSL-016: the invite arrives as `Authorization: Invite <code>`.
const inviteOf = (request) => {
  const authorization = request.headers.get('authorization') ?? '';
  return authorization.startsWith('Invite ') ? authorization.slice('Invite '.length).trim() : null;
};

const saveExpiry = (db, mailboxId, expiresAt) =>
  db.prepare('INSERT INTO mailboxes (mailbox_id, expires_at) VALUES (?, ?) ON CONFLICT (mailbox_id) DO UPDATE SET expires_at = excluded.expires_at')
    .bind(mailboxId, expiresAt);

const liveMailbox = async (db, mailboxId, now) => {
  const row = await db.prepare('SELECT expires_at FROM mailboxes WHERE mailbox_id = ?').bind(mailboxId).first();
  if (row === null || row.expires_at > now) return row;
  await db.batch([
    db.prepare('DELETE FROM devices WHERE mailbox_id = ?').bind(mailboxId),
    db.prepare('DELETE FROM mailboxes WHERE mailbox_id = ?').bind(mailboxId),
  ]);
  return null;
};

const read = async (db, mailboxId, now) => {
  if (!isMailboxId(mailboxId)) return refuse(400);
  const mailbox = await liveMailbox(db, mailboxId, now);
  const rows = mailbox === null ? [] : (await db
    .prepare('SELECT slot_id, device_id, received_at, state, chunks FROM devices WHERE mailbox_id = ?')
    .bind(mailboxId).all()).results;
  const devices = rows.map((row) => ({
    slotId: row.slot_id,
    deviceId: row.device_id,
    receivedAt: row.received_at,
    state: row.state === null ? null : JSON.parse(row.state),
    chunks: sortedChunks(JSON.parse(row.chunks)),
  }));
  return json(200, { devices }, { 'access-control-allow-origin': '*' });
};

const write = async (db, mailboxId, slotId, deviceId, text, now, invite) => {
  if (!isMailboxId(mailboxId) || !isShortId(slotId) || !isShortId(deviceId)) return refuse(400);
  const post = readPost(text);
  if (post.status) return refuse(post.status);
  if (post.expiresAt <= now) return refuse(410);
  if (tooLarge(post.items)) return refuse(413);
  const mailbox = await liveMailbox(db, mailboxId, now);
  if (mailbox === null && !(await acceptsInvite(d1PlanLinkStore(db), invite))) return refuse(401);
  const stored = await db
    .prepare('SELECT received_at, epoch, state, chunks FROM devices WHERE mailbox_id = ? AND slot_id = ? AND device_id = ?')
    .bind(mailboxId, slotId, deviceId).first();
  if (stored !== null && now - stored.received_at < LIMITS.minPostGapSeconds) return refuse(429);
  if (stored === null && mailbox !== null) {
    const { count } = await db.prepare('SELECT COUNT(*) AS count FROM devices WHERE mailbox_id = ?').bind(mailboxId).first();
    if (count >= LIMITS.devicesPerMailbox) return refuse(413);
  }
  const current = stored === null ? emptyDevice()
    : { epoch: stored.epoch, state: stored.state === null ? null : JSON.parse(stored.state), chunks: JSON.parse(stored.chunks) };
  const next = merge(current, post.items);
  if (next.status) return refuse(next.status);
  const expiresAt = Math.max(mailbox === null ? 0 : mailbox.expires_at, clampExpiry(post.expiresAt, now));
  await db.batch([
    saveExpiry(db, mailboxId, expiresAt),
    db.prepare(`INSERT INTO devices (mailbox_id, slot_id, device_id, received_at, epoch, state, chunks) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (mailbox_id, slot_id, device_id) DO UPDATE SET received_at = excluded.received_at, epoch = excluded.epoch,
      state = excluded.state, chunks = excluded.chunks`)
      .bind(mailboxId, slotId, deviceId, now, next.epoch, next.state === null ? null : JSON.stringify(next.state), JSON.stringify(next.chunks)),
  ]);
  return json(200, { receivedAt: now });
};

// FR-PSL-016: the leader opens the mailbox ahead of the first report, so members need no invite.
const open = async (db, mailboxId, text, now, invite) => {
  if (!isMailboxId(mailboxId)) return refuse(400);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(400);
  }
  if (body === null || typeof body !== 'object' || !Number.isInteger(body.expiresAt)) return refuse(400);
  if (body.expiresAt <= now) return refuse(410);
  if (!(await acceptsInvite(d1PlanLinkStore(db), invite))) return refuse(401);
  const mailbox = await liveMailbox(db, mailboxId, now);
  const expiresAt = Math.max(mailbox === null ? 0 : mailbox.expires_at, clampExpiry(body.expiresAt, now));
  await saveExpiry(db, mailboxId, expiresAt).run();
  return json(200, { expiresAt });
};

// weather-relay-v1 and weather-relay-township: only the location id arrives; nothing about the plan or the phone is read or logged.
const weather = async (env, serve, id, now) => {
  const result = await serve({
    key: env.CWA_KEY,
    base: env.CWA_BASE ?? CWA_BASE,
    store: d1WeatherStore(env.DB),
    fetchSource: (url, headers) => fetch(url, { headers: { 'user-agent': 'ht-live-relay', ...headers } }),
    now,
  }, id);
  return result.status === 200
    ? new Response(result.body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' } })
    : refuse(result.status);
};

// rain-map-v1: nothing arrives but the request itself.
const rainMap = async (env, now) => {
  const result = await serveRainMap({
    key: env.CWA_KEY,
    base: env.CWA_BASE ?? CWA_BASE,
    store: d1RainMapStore(env.DB),
    fetchSource: (url, headers) => fetch(url, { headers: { 'user-agent': 'ht-live-relay', ...headers } }),
    now,
  });
  return result.status === 200
    ? new Response(result.body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' } })
    : refuse(result.status);
};

// plan-link-v1 §3: the write token arrives as `X-Write-Token`.
const planLink = async (env, request, shareId, now) => {
  const url = new URL(request.url);
  const result = await servePlanLink({ store: d1PlanLinkStore(env.DB), now }, {
    method: request.method,
    shareId,
    have: url.searchParams.get('have'),
    invite: inviteOf(request),
    token: request.headers.get('x-write-token'),
    text: request.method === 'PUT' ? await request.text() : null,
  });
  return new Response(result.body, { status: result.status, headers: result.headers });
};

// pairing-v1 §4: which action a /v1/r/ path names; the write token arrives as `X-Write-Token`.
const INBOX_ACTIONS = { POST: 'create', GET: 'read', DELETE: 'delete' };
const pairingAction = (method, parts) => {
  if (parts.length === 3 && parts[2] === 'status') return method === 'POST' ? { action: 'status' } : null;
  if (parts.length === 3) return INBOX_ACTIONS[method] ? { action: INBOX_ACTIONS[method], inboxId: parts[2] } : null;
  if (parts.length === 4 && method === 'POST' && (parts[3] === 'accept' || parts[3] === 'close')) return { action: parts[3], inboxId: parts[2] };
  if (parts.length === 5 && method === 'PUT' && parts[3] === 'd') return { action: 'deliver', inboxId: parts[2], shareId: parts[4] };
  if (parts.length === 6 && method === 'POST' && parts[3] === 'd' && parts[5] === 'reply') return { action: 'reply', inboxId: parts[2], shareId: parts[4] };
  return null;
};

const pairing = async (env, request, route, now) => {
  const result = await servePairing({ store: d1PairingStore(env.DB), now }, {
    ...route,
    invite: inviteOf(request),
    token: request.headers.get('x-write-token'),
    text: request.method === 'GET' || request.method === 'DELETE' ? null : await request.text(),
  });
  return new Response(result.body, { status: result.status, headers: result.headers });
};

const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;

// plan-link-v1 §4 and pairing-v1 §2: one static page for every well-formed id, never looked up.
const landing = (request, shareId, kind = 'plan') => (SHARE_ID.test(shareId)
  ? new Response(landingPage(request.headers.get('accept-language'), kind), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=3600',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    },
  })
  : refuse(404));

export default {
  async fetch(request, env) {
    const now = nowSeconds();
    const parts = new URL(request.url).pathname.split('/').slice(1);
    if (request.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'health') {
      return json(200, { protocol: 'ht-live', versions: [1] }, { 'access-control-allow-origin': '*' });
    }
    if (request.method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'm') {
      return read(env.DB, parts[2], now);
    }
    if (request.method === 'POST' && parts.length === 5 && parts[0] === 'v1' && parts[1] === 'm') {
      return write(env.DB, parts[2], parts[3], parts[4], await request.text(), now, inviteOf(request));
    }
    if (request.method === 'POST' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'm') {
      return open(env.DB, parts[2], await request.text(), now, inviteOf(request));
    }
    if (request.method === 'GET' && parts.length === 4 && parts[0] === 'weather' && parts[1] === 'v1' && parts[2] === 'mountain') {
      return weather(env, serveWeather, parts[3], now);
    }
    if (request.method === 'GET' && parts.length === 4 && parts[0] === 'weather' && parts[1] === 'v1' && parts[2] === 'township') {
      return weather(env, serveTownshipWeather, parts[3], now);
    }
    if (request.method === 'GET' && parts.length === 3 && parts[0] === 'weather' && parts[1] === 'v1' && parts[2] === 'rain-map') {
      return rainMap(env, now);
    }
    if (['GET', 'PUT', 'DELETE'].includes(request.method) && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'p') {
      return planLink(env, request, parts[2], now);
    }
    if (request.method === 'GET' && parts.length === 2 && parts[0] === 'p') {
      return landing(request, parts[1]);
    }
    if (parts.length >= 3 && parts[0] === 'v1' && parts[1] === 'r') {
      const route = pairingAction(request.method, parts);
      if (route !== null) return pairing(env, request, route, now);
    }
    if (request.method === 'GET' && parts.length === 2 && parts[0] === 'r') {
      return landing(request, parts[1], 'pair');
    }
    return refuse(404);
  },

  async scheduled(_event, env) {
    const now = nowSeconds();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM devices WHERE mailbox_id IN (SELECT mailbox_id FROM mailboxes WHERE expires_at <= ?)').bind(now),
      env.DB.prepare('DELETE FROM mailboxes WHERE expires_at <= ?').bind(now),
    ]);
    await sweepPlanLinks(d1PlanLinkStore(env.DB), now);
    await sweepPairing(d1PairingStore(env.DB), now);
  },
};

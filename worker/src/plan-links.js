// plan-link-v1 §3: sealed trip plans under random ids. The relay never sees the key; it keeps only hashes of the invite
// code and the write token. Kept free of Cloudflare APIs except in d1PlanLinkStore, so the rules run under node --test.

const DAY_SECONDS = 86_400;
const MAX_PREUPLOAD_RETIREMENTS = 4_096;

export const PLAN_LINK_LIMITS = Object.freeze({
  sealedChars: Math.ceil((1_048_576 * 4) / 3),
  activeLinksPerInvite: 20,
  createsPerInviteDay: 10,
  updatesPerLinkDay: 30,
  readsPerLinkDay: 1_000,
  maxLifetimeSeconds: 400 * DAY_SECONDS,
});

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const isBase64Url = (text, bytes) =>
  typeof text === 'string' && BASE64URL.test(text) && text.length % 4 !== 1 &&
  (bytes === undefined || text.length === Math.ceil((bytes * 4) / 3));
const isShareId = (text) => isBase64Url(text, 16);
const isWriteToken = (text) => isBase64Url(text, 32);
const isPositiveInteger = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 1;

const json = (status, body, headers = {}) => ({ status, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
const refuse = (status) => json(status, { error: status });
const CORS = { 'access-control-allow-origin': '*' };

export const sha256Hex = async (text) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

const dayOf = (now) => Math.floor(now / DAY_SECONDS);

const liveLink = async (store, shareId, now) => {
  const row = await store.link(shareId);
  return row !== null && row.expiresAt > now ? row : null;
};

const validInvite = async (store, hash) => {
  const invite = await store.invite(hash);
  return invite !== null && invite.revokedAt === null;
};

/** FR-PSL-016: whether [code] is a known, unrevoked invite; mailboxes come into being only with one. */
export const acceptsInvite = async (store, code) =>
  typeof code === 'string' && code.length > 0 && validInvite(store, await sha256Hex(code));

const readUpload = (text) => {
  if (typeof text !== 'string' || text.length > PLAN_LINK_LIMITS.sealedChars + 256) return { status: 413 };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { status: 400 };
  }
  if (body === null || typeof body !== 'object' || !isPositiveInteger(body.version) || !Number.isInteger(body.expiresAt)) return { status: 400 };
  if (typeof body.sealed !== 'string' || body.sealed.length === 0 || !isBase64Url(body.sealed)) return { status: 400 };
  if (body.sealed.length > PLAN_LINK_LIMITS.sealedChars) return { status: 413 };
  return { version: body.version, expiresAt: body.expiresAt, sealed: body.sealed };
};

const upload = async (store, now, { shareId, invite, token, text }) => {
  if (!isShareId(shareId) || !isWriteToken(token)) return refuse(400);
  const post = readUpload(text);
  if (post.status) return refuse(post.status);
  if (post.expiresAt <= now) return refuse(410);
  if (post.expiresAt > now + PLAN_LINK_LIMITS.maxLifetimeSeconds) return refuse(400);
  if (typeof invite !== 'string' || invite.length === 0) return refuse(401);
  const inviteHash = await sha256Hex(invite);
  if (!(await validInvite(store, inviteHash))) return refuse(401);
  const tokenHash = await sha256Hex(token);
  if (await store.retired(shareId, tokenHash, now)) return refuse(410);
  const existing = await liveLink(store, shareId, now);
  const row = { shareId, tokenHash, version: post.version, sealed: post.sealed, expiresAt: post.expiresAt, updatedAt: now };
  const save = async (ownerInvite, status) => {
    if (await store.save({ ...row, inviteHash: ownerInvite }, inviteHash)) return json(status, { version: post.version });
    if (!(await validInvite(store, inviteHash)) || !(await validInvite(store, ownerInvite))) return refuse(401);
    return refuse(await store.retired(shareId, tokenHash, now) ? 410 : 409);
  };
  if (existing !== null) {
    if (existing.tokenHash !== tokenHash) return refuse(403);
    if (!(await validInvite(store, existing.inviteHash))) return refuse(401);
    if (post.version <= existing.version) return refuse(409);
    if ((await store.bump(`update:${shareId}`, dayOf(now))) > PLAN_LINK_LIMITS.updatesPerLinkDay) return refuse(429);
    return save(existing.inviteHash, 200);
  }
  if ((await store.activeLinks(inviteHash, now)) >= PLAN_LINK_LIMITS.activeLinksPerInvite) return refuse(429);
  if ((await store.bump(`create:${inviteHash}`, dayOf(now))) > PLAN_LINK_LIMITS.createsPerInviteDay) return refuse(429);
  return save(inviteHash, 201);
};

const read = async (store, now, { shareId, have }) => {
  if (!isShareId(shareId)) return refuse(400);
  if (have !== undefined && have !== null && !/^\d{1,15}$/.test(have)) return refuse(400);
  const link = await liveLink(store, shareId, now);
  if (link === null) return { ...refuse(404), headers: { ...refuse(404).headers, ...CORS } };
  if ((await store.bump(`read:${shareId}`, dayOf(now))) > PLAN_LINK_LIMITS.readsPerLinkDay) return refuse(429);
  if (have !== undefined && have !== null && Number(have) >= link.version) return { status: 204, body: null, headers: CORS };
  return json(200, { version: link.version, expiresAt: link.expiresAt, updatedAt: link.updatedAt, sealed: link.sealed }, CORS);
};

const remove = async (store, now, { shareId, token }) => {
  if (!isShareId(shareId) || !isWriteToken(token)) return refuse(400);
  const status = await store.retire(shareId, await sha256Hex(token), now);
  return status === 204 ? { status, body: null, headers: {} } : refuse(status);
};

/** request: { method, shareId, have?, invite?, token?, text? }; answers { status, body (string or null), headers }. */
export const servePlanLink = async ({ store, now }, request) => {
  if (request.method === 'PUT') return upload(store, now, request);
  if (request.method === 'GET') return read(store, now, request);
  if (request.method === 'DELETE') return remove(store, now, request);
  return refuse(405);
};

export const sweepPlanLinks = (store, now) => store.sweep(now, dayOf(now));

export const d1PlanLinkStore = (db) => ({
  invite: async (hash) => {
    const row = await db.prepare('SELECT revoked_at FROM invites WHERE code_hash = ?').bind(hash).first();
    return row === null ? null : { revokedAt: row.revoked_at };
  },
  link: async (shareId) => {
    const row = await db.prepare('SELECT share_id, invite_hash, token_hash, version, sealed, expires_at, updated_at FROM plan_links WHERE share_id = ?')
      .bind(shareId).first();
    return row === null ? null : {
      shareId: row.share_id, inviteHash: row.invite_hash, tokenHash: row.token_hash, version: row.version,
      sealed: row.sealed, expiresAt: row.expires_at, updatedAt: row.updated_at,
    };
  },
  activeLinks: async (inviteHash, now) =>
    (await db.prepare('SELECT COUNT(*) AS count FROM plan_links WHERE invite_hash = ? AND expires_at > ?').bind(inviteHash, now).first()).count,
  bump: async (key, day) => (await db.prepare(`INSERT INTO plan_link_counters (key, day, count) VALUES (?, ?, 1)
      ON CONFLICT (key) DO UPDATE SET count = CASE WHEN plan_link_counters.day = excluded.day THEN plan_link_counters.count + 1 ELSE 1 END,
      day = excluded.day RETURNING count`).bind(key, day).first()).count,
  retired: async (shareId, tokenHash, now) => (await db.prepare(
    'SELECT 1 FROM retired_plan_links WHERE share_id = ? AND token_hash = ? AND expires_at > ?',
  ).bind(shareId, tokenHash, now).first()) !== null,
  save: async (row, inviteHash) => (await db.prepare(`INSERT INTO plan_links (share_id, invite_hash, token_hash, version, sealed, expires_at, updated_at)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
      SELECT 1 FROM retired_plan_links WHERE share_id = ? AND token_hash = ? AND expires_at > ?
    ) AND EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL)
      AND EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND revoked_at IS NULL)
    ON CONFLICT (share_id) DO UPDATE SET invite_hash = excluded.invite_hash, token_hash = excluded.token_hash,
      version = excluded.version, sealed = excluded.sealed, expires_at = excluded.expires_at, updated_at = excluded.updated_at
    WHERE plan_links.expires_at <= excluded.updated_at OR
      (plan_links.token_hash = excluded.token_hash AND plan_links.version < excluded.version)
    RETURNING share_id`).bind(row.shareId, row.inviteHash, row.tokenHash, row.version, row.sealed, row.expiresAt, row.updatedAt,
    row.shareId, row.tokenHash, row.updatedAt, row.inviteHash, inviteHash).first()) !== null,
  retire: async (id, tokenHash, now) => {
    const [conflict, , , retired] = await db.batch([
      db.prepare('SELECT 1 FROM plan_links WHERE share_id = ? AND token_hash <> ? AND expires_at > ?').bind(id, tokenHash, now),
      db.prepare(`INSERT INTO retired_plan_links (share_id, token_hash, expires_at, preupload_retirement)
        SELECT ?, ?, ?, NOT EXISTS (SELECT 1 FROM plan_links WHERE share_id = ? AND token_hash = ?)
        WHERE NOT EXISTS (SELECT 1 FROM plan_links WHERE share_id = ? AND token_hash <> ? AND expires_at > ?)
        AND (EXISTS (SELECT 1 FROM plan_links WHERE share_id = ? AND token_hash = ?)
          OR (SELECT COUNT(*) FROM (SELECT 1 FROM retired_plan_links WHERE preupload_retirement = 1 AND expires_at > ? LIMIT ?)) < ?)
        ON CONFLICT (share_id, token_hash) DO NOTHING`).bind(id, tokenHash, now + PLAN_LINK_LIMITS.maxLifetimeSeconds,
        id, tokenHash, id, tokenHash, now, id, tokenHash, now, MAX_PREUPLOAD_RETIREMENTS, MAX_PREUPLOAD_RETIREMENTS),
      db.prepare(`DELETE FROM plan_links WHERE share_id = ? AND (token_hash = ? OR expires_at <= ?)
        AND EXISTS (SELECT 1 FROM retired_plan_links WHERE share_id = ? AND token_hash = ?)`).bind(id, tokenHash, now, id, tokenHash),
      db.prepare('SELECT 1 FROM retired_plan_links WHERE share_id = ? AND token_hash = ?').bind(id, tokenHash),
    ]);
    if (conflict.results.length) return 403;
    return retired.results.length ? 204 : 429;
  },
  sweep: async (now, day) => {
    await db.batch([
      db.prepare('DELETE FROM plan_links WHERE expires_at <= ?').bind(now),
      db.prepare('DELETE FROM plan_link_counters WHERE day < ?').bind(day),
      db.prepare('DELETE FROM retired_plan_links WHERE expires_at <= ?').bind(now),
    ]);
  },
});

const LANDING = {
  'zh-Hant': {
    title: 'Hiking Tracker 行程計畫',
    lead: '這是一份以 Hiking Tracker 分享的行程計畫。計畫內容經過加密，只有 App 能開啟。',
    open: '用 App 開啟',
    copy: '複製連結',
    copied: '已複製',
    fallback: '如果按鈕沒有反應（例如在 LINE 裡），請複製連結，到 App 的「行程 › ＋ › 從連結加入」貼上。',
    expired: '若 App 顯示連結已失效，請向領隊索取新的連結。',
  },
  ja: {
    title: 'Hiking Tracker 山行計画',
    lead: 'Hiking Tracker で共有された山行計画です。内容は暗号化されていて、アプリでのみ開けます。',
    open: 'アプリで開く',
    copy: 'リンクをコピー',
    copied: 'コピーしました',
    fallback: 'ボタンが反応しないとき（LINE 内など）は、リンクをコピーしてアプリの「山行 › ＋ › リンクから参加」に貼り付けてください。',
    expired: 'アプリでリンクが無効と表示されたら、リーダーに新しいリンクを依頼してください。',
  },
  en: {
    title: 'Hiking Tracker trip plan',
    lead: 'This is a trip plan shared with Hiking Tracker. It is encrypted and only the app can open it.',
    open: 'Open in the app',
    copy: 'Copy link',
    copied: 'Copied',
    fallback: 'If the button does nothing (for example inside LINE), copy the link and paste it in the app under Trips › + › Join from link.',
    expired: 'If the app says the link no longer works, ask the trip leader for a new one.',
  },
};

// pairing-v1 §2: the pairing link's page, same frame, different words and scheme.
const PAIR_LANDING = {
  'zh-Hant': {
    title: 'Hiking Tracker 配對邀請',
    lead: '接受配對後，對方分享給你的行程計畫會自動出現在你的 App。配對內容經過加密，只有 App 能開啟。',
    open: '用 App 開啟',
    copy: '複製連結',
    copied: '已複製',
    fallback: '如果按鈕沒有反應（例如在 LINE 裡），請複製連結，到 App 的「行程 › ＋ › 從連結加入」貼上。',
    expired: '若 App 顯示配對已失效，請向傳連結給你的人索取新的配對連結。',
  },
  ja: {
    title: 'Hiking Tracker ペアリングの招待',
    lead: 'ペアリングすると、相手が共有した山行計画が自動でアプリに届きます。内容は暗号化されていて、アプリでのみ開けます。',
    open: 'アプリで開く',
    copy: 'リンクをコピー',
    copied: 'コピーしました',
    fallback: 'ボタンが反応しないとき（LINE 内など）は、リンクをコピーしてアプリの「山行 › ＋ › リンクから参加」に貼り付けてください。',
    expired: 'アプリでペアリングが無効と表示されたら、送ってくれた人に新しいリンクを依頼してください。',
  },
  en: {
    title: 'Hiking Tracker pairing invitation',
    lead: 'Once you accept this pairing, the trip plans this person shares with you appear in your app by themselves. It is encrypted and only the app can open it.',
    open: 'Open in the app',
    copy: 'Copy link',
    copied: 'Copied',
    fallback: 'If the button does nothing (for example inside LINE), copy the link and paste it in the app under Trips › + › Join from link.',
    expired: 'If the app says the pairing no longer works, ask the person who sent it for a new pairing link.',
  },
};

const LANDING_KINDS = {
  plan: { text: LANDING, scheme: 'hikingtracker://plan-link?u=' },
  pair: { text: PAIR_LANDING, scheme: 'hikingtracker://pair?u=' },
};

const landingLanguage = (acceptLanguage) => {
  const first = (acceptLanguage ?? '').split(',').map((part) => part.trim().toLowerCase()).find((part) => part.length > 0) ?? '';
  if (first.startsWith('zh')) return 'zh-Hant';
  if (first.startsWith('ja')) return 'ja';
  return 'en';
};

/** plan-link-v1 §4: the same static page for every id; the key stays in the fragment and only the script reads it. */
export const landingPage = (acceptLanguage, kind = 'plan') => {
  const lang = landingLanguage(acceptLanguage);
  const { text: texts, scheme } = LANDING_KINDS[kind];
  const text = texts[lang];
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${text.title}</title>
<style>
body{font:16px/1.6 system-ui,-apple-system,sans-serif;margin:0;padding:32px 20px;background:#f4f1ea;color:#1f2a24}
main{max-width:420px;margin:0 auto}
h1{font-size:20px;margin:0 0 12px}
a.button,button{display:block;width:100%;box-sizing:border-box;margin:12px 0;padding:14px;border-radius:12px;border:0;font:inherit;font-weight:600;text-align:center;text-decoration:none}
a.button{background:#2f5d3a;color:#fff}
button{background:#e2ddd2;color:#1f2a24}
p.note{font-size:14px;color:#4b5650}
</style>
</head>
<body>
<main>
<h1>${text.title}</h1>
<p>${text.lead}</p>
<a class="button" id="open" href="#">${text.open}</a>
<button type="button" id="copy">${text.copy}</button>
<p class="note">${text.fallback}</p>
<p class="note">${text.expired}</p>
</main>
<script>
document.getElementById('open').href = ${JSON.stringify(scheme)} + encodeURIComponent(location.href);
document.getElementById('copy').addEventListener('click', function () {
  var button = this;
  var done = function () { button.textContent = ${JSON.stringify(text.copied)}; };
  if (navigator.clipboard) { navigator.clipboard.writeText(location.href).then(done); return; }
  var field = document.createElement('textarea');
  field.value = location.href;
  document.body.appendChild(field);
  field.select();
  document.execCommand('copy');
  document.body.removeChild(field);
  done();
});
</script>
</body>
</html>
`;
};

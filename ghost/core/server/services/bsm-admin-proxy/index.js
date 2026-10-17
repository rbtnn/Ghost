/**
 * bsm-admin-proxy
 * ==============
 * Server-side relay for the small set of Admin API operations the backspace.fm
 * theme needs (create a draft live/archive post, invite an author).
 *
 * The Ghost Admin API key lives ONLY in the Ghost config
 * (`bsmAdminProxy.adminKey`), never in client-side JS.
 *
 * Authorization:
 *   - createPost  : admin members only. The member's uuid (resolved from the
 *                   session) must be in `bsmAdminProxy.memberUuids`.
 *   - createInvite: OPEN to everyone (2026-12-06). `/invite-author/` is a public
 *                   signup form, so any visitor may request an author invite.
 *                   Abuse is bounded by an IP rate limit (below) and by the
 *                   fact that only a Ghost "Author" invite is ever created.
 *
 * Config (in config.production.json):
 *   "bsmAdminProxy": {
 *     "adminKey": "id:secret",
 *     "memberUuids": ["<uuid>", ...],
 *     "authorRoleId": "<ghost role id>",   // optional, default = Author
 *     "inviteRateLimit": {                 // optional
 *       "windowMinutes": 60,              // default 60
 *       "maxPerWindow": 5                // default 5
 *     }
 *   }
 */
const crypto = require('crypto');
const config = require('../../../shared/config');
const errors = require('@tryghost/errors');
const { escapeNqlString } = require('@tryghost/nql-string');

const DEFAULT_AUTHOR_ROLE_ID = '625058cc2938e6d91d3f6f2d';
const ADMIN_JWT_TTL_SECONDS = 60 * 5; // Ghost admin tokens are valid up to 5 min

// Public invite form abuse limits (per client IP).
const DEFAULT_INVITE_RATE_WINDOW_MINUTES = 60;
const DEFAULT_INVITE_RATE_MAX = 5;

/**
 * In-memory sliding-window rate limiter for the public invite endpoint.
 * Ghost runs as a single node process here, so a module-level Map is enough;
 * it is pruned lazily so it cannot grow without bound.
 */
const inviteRateHits = new Map();

/** Best-effort client IP (honours the proxy headers Ghost sits behind). */
function clientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    // The left-most entry is the original client; Ghost's proxy appends.
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.connection?.remoteAddress || 'unknown';
}

/**
 * Returns true when the caller is still under the invite rate limit, and
 * records the hit. Returns false when the limit is exhausted.
 */
function takeInviteRateLimit(req) {
  const cfg = bsmAdminProxyConfig();
  const limits = cfg.inviteRateLimit || {};
  const windowMs =
    (Number(limits.windowMinutes) > 0
      ? Number(limits.windowMinutes)
      : DEFAULT_INVITE_RATE_WINDOW_MINUTES) *
    60 *
    1000;
  const max =
    Number(limits.maxPerWindow) > 0 ? Number(limits.maxPerWindow) : DEFAULT_INVITE_RATE_MAX;

  const now = Date.now();
  const key = clientIp(req);
  const hits = (inviteRateHits.get(key) || []).filter((t) => now - t < windowMs);

  if (hits.length >= max) {
    inviteRateHits.set(key, hits);
    return false;
  }

  hits.push(now);
  inviteRateHits.set(key, hits);

  // Opportunistic prune: drop entries that have fully expired.
  if (inviteRateHits.size > 1000) {
    for (const [k, v] of inviteRateHits) {
      if (v.every((t) => now - t >= windowMs)) {
        inviteRateHits.delete(k);
      }
    }
  }
  return true;
}

/** Reset the limiter (used by tests). */
function resetInviteRateLimit() {
  inviteRateHits.clear();
}

const bsmAdminProxyConfig = () => config.get('bsmAdminProxy') || {};

/** base64url encoding (URL-safe, no padding). */
function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/** Sign a short-lived Ghost Admin API JWT from the id:secret admin key. */
function createAdminToken(adminKey) {
  const [id, secret] = adminKey.split(':');
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', kid: id, typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({ iat: now, exp: now + ADMIN_JWT_TTL_SECONDS, aud: '/admin/' }),
  );
  const signature = crypto
    .createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(`${header}.${payload}`)
    .digest('base64')
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${header}.${payload}.${signature}`;
}

/**
 * True when the requester (resolved from the member session by loadMemberSession)
 * is a logged-in member whose uuid is in bsmAdminProxy.memberUuids.
 */
function isAuthorizedAdminMember(req) {
  const cfg = bsmAdminProxyConfig();
  const member = req.member;
  if (!member) {
    return false;
  }
  const uuid = member.uuid ?? (typeof member.get === 'function' ? member.get('uuid') : null);
  return Array.isArray(cfg.memberUuids) && cfg.memberUuids.includes(uuid);
}

/** Absolute base URL of the Ghost Admin API for this instance. */
function adminBaseUrl() {
  const siteUrl = (config.get('url') || 'https://backspace.fm').replace(/\/$/, '');
  return `${siteUrl}/ghost/api/admin/`;
}

/** POST a payload to the Admin API with a freshly-signed server-side JWT. */
async function adminRequest(path, { method = 'POST', body = null } = {}) {
  const cfg = bsmAdminProxyConfig();
  if (!cfg.adminKey) {
    return {
      ok: false,
      status: 500,
      data: { errors: [{ message: 'bsmAdminProxy.adminKey is not configured' }] },
    };
  }
  const response = await fetch(`${adminBaseUrl()}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Ghost ${createAdminToken(cfg.adminKey)}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  // Read the body as text and parse defensively: response.json() can throw and
  // otherwise mask a successful create when the body cannot be parsed.
  let data = {};
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // non-JSON body; keep data = {}
    }
  }
  return { ok: response.ok, status: response.status, data, text };
}

/** Look the created post up by slug (returns the first match). */
async function findPostBySlug(slug) {
  if (!slug) {
    return null;
  }
  const res = await adminRequest(`posts/?filter=${encodeURIComponent('slug:' + slug)}&limit=1`);
  return res.ok ? res.data?.posts?.[0] || null : null;
}

/** Look up a staff user (User) by email. Returns null when nobody has it. */
async function findUserByEmail(email) {
  if (!email) {
    return null;
  }
  // NOTE: email は必ず NQL の文字列リテラルとしてクォートする。
  // クォートしないと `+`（例: naru+test@gmail.com）が演算子として扱われ、
  // NQL パースエラーになり「未登録」と誤判定される恐れがある。
  const res = await adminRequest(
    `users/?filter=${encodeURIComponent('email:' + escapeNqlString(email))}&limit=1`,
    { method: 'GET' },
  );
  if (!res.ok) {
    // 照会に失敗した場合は「未登録」と誤判定しないよう、呼び出し側に伝播させる。
    throw new errors.InternalServerError({
      message: 'Admin API error while looking up user by email',
      statusCode: res.status,
      errorDetails: res.data,
    });
  }
  return res.data?.users?.[0] || null;
}

/** Look up a pending/sent invite by email. Returns null when there is none. */
async function findInviteByEmail(email) {
  if (!email) {
    return null;
  }
  const res = await adminRequest(
    `invites/?filter=${encodeURIComponent('email:' + escapeNqlString(email))}&limit=1`,
    { method: 'GET' },
  );
  if (!res.ok) {
    // 招待の照会失敗は致命的ではない（add が既存を整理するため）。null 扱いにする。
    return null;
  }
  return res.data?.invites?.[0] || null;
}

/** Small helper to truncate raw response text for diagnostics. */
function safeSnippet(text) {
  if (typeof text !== 'string') {
    return text;
  }
  return text.length > 400 ? text.slice(0, 400) + '…' : text;
}

function reject(res, status, message) {
  return res.status(status).json({ ok: false, error: message });
}

async function createPost(req, res, next) {
  try {
    if (!isAuthorizedAdminMember(req)) {
      return reject(res, 403, 'Forbidden: not an authorised admin member');
    }
    const post = req.body?.post;
    if (!post || typeof post !== 'object') {
      return reject(res, 400, 'POST body must contain { post: {...} }');
    }
    const result = await adminRequest('posts/', { body: { posts: [post] } });
    let created = result.ok ? result.data?.posts?.[0] || null : null;
    let lookedUp = false;
    if (result.ok && !created) {
      created = await findPostBySlug(post.slug);
      lookedUp = true;
    }
    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        error: 'Admin API error',
        data: result.data,
        status: result.status,
        raw: safeSnippet(result.text),
      });
    }
    return res.json({
      ok: true,
      post: created,
      status: result.status,
      raw: safeSnippet(result.text),
      lookedUp,
    });
  } catch (err) {
    return next(err);
  }
}

async function createInvite(req, res, next) {
  try {
    // rbtnn: this endpoint backs the PUBLIC `/invite-author/` signup form, so it
    // is intentionally NOT gated on bsmAdminProxy.memberUuids (2026-12-06).
    // The Admin API key still never reaches the browser, and only an "Author"
    // invite can be created. Abuse is bounded by an IP rate limit.
    if (!takeInviteRateLimit(req)) {
      return res.status(429).json({
        ok: false,
        reason: 'rate-limited',
        error: '招待のリクエストが多すぎます。しばらく待ってから再度お試しください。',
      });
    }

    const email = req.body?.email;
    if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return reject(res, 400, 'POST body must contain a valid { email }');
    }

    // CASE: すでにスタッフ（User）として登録済みのメールには招待を送らない。
    // 招待作成自体は重複を弾かないため、ここで先に照会して明示的に知らせる。
    const existingUser = await findUserByEmail(email);
    if (existingUser) {
      return res.status(409).json({
        ok: false,
        reason: 'already-registered',
        error: `${email} はすでに登録済みのメールアドレスです。`,
        user: {
          email: existingUser.email || email,
          name: existingUser.name || '',
          status: existingUser.status || '',
        },
      });
    }

    // CASE: 過去の招待が残っている場合は「再送」として扱う。
    // invites.add は既存招待を削除して作り直すため、エラーにはならない。
    const existingInvite = await findInviteByEmail(email);

    const cfg = bsmAdminProxyConfig();
    const roleId = cfg.authorRoleId || DEFAULT_AUTHOR_ROLE_ID;
    const result = await adminRequest('invites/', {
      body: { invites: [{ email, role_id: roleId }] },
    });
    if (!result.ok) {
      const adminMessage = Array.isArray(result.data?.errors)
        ? result.data.errors
            .map((e) => e.message)
            .filter(Boolean)
            .join(' / ')
        : '';
      return res.status(result.status).json({
        ok: false,
        reason: 'admin-api-error',
        error: adminMessage || `招待の作成に失敗しました（HTTP ${result.status}）。`,
        data: result.data,
        text: safeSnippet(result.text),
      });
    }

    return res.json({
      ok: true,
      resent: Boolean(existingInvite),
      previousInvite: existingInvite
        ? {
            email: existingInvite.email || email,
            status: existingInvite.status || '',
            expires: existingInvite.expires || null,
          }
        : null,
      invite: result.data?.invites?.[0] || null,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = { createPost, createInvite, resetInviteRateLimit };

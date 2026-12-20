import { sendPush, b64urlEncode, b64urlDecode } from './webpush.js';

// Zero-knowledge design: the phone derives keys from the password and encrypts all
// period data before upload. The server only sees usernames, encrypted blobs, a hash
// of a login key, and reminder timestamps.

const enc = new TextEncoder();
const DAY_MS = 86400000;
const COOKIE = 'pt_session';
const BASE = '/period-tracker';
const SESSION_DAYS = 365;
const MAX_VAULT = 512 * 1024;
const MAX_REMINDERS = 40;

// ---------- helpers ----------

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

const b64ok = (s, max = 4096) => typeof s === 'string' && s.length > 0 && s.length <= max && /^[A-Za-z0-9_-]+$/.test(s);

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function hmac(secret, data) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64urlEncode(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

// The client already ran 600k PBKDF2 rounds; this extra server-side hash means a
// stolen database can't be replayed as login keys.
async function hashKey(keyB64, saltB64) {
  const key = await crypto.subtle.importKey('raw', b64urlDecode(keyB64), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64urlDecode(saltB64), iterations: 10000 }, key, 256);
  return b64urlEncode(bits);
}

const newSalt = () => b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));

function normUsername(u) {
  const s = String(u || '').trim().toLowerCase();
  return /^[a-z0-9_.-]{3,32}$/.test(s) ? s : null;
}

// Same answer shape for unknown users, so usernames can't be probed.
async function fakeSalt(env, username, label) {
  return (await hmac(env.SESSION_SECRET, `${label}:${username}`)).slice(0, 22);
}

async function rateLimit(env, key, max, windowSec) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT count, reset_at FROM rate_limits WHERE key = ?').bind(key).first();
  if (!row || row.reset_at < now) {
    await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)')
      .bind(key, now + windowSec * 1000).run();
    return true;
  }
  if (row.count >= max) return false;
  await env.DB.prepare('UPDATE rate_limits SET count = count + 1 WHERE key = ?').bind(key).run();
  return true;
}

// ---------- sessions ----------

async function makeSession(env, user) {
  const exp = Date.now() + SESSION_DAYS * DAY_MS;
  const data = `${user.id}.${user.session_gen}.${exp}`;
  return `${data}.${await hmac(env.SESSION_SECRET, data)}`;
}

const sessionCookie = (token) =>
  `${COOKIE}=${token}; Path=${BASE}; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
const clearCookie = `${COOKIE}=; Path=${BASE}; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

async function currentUser(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return null;
  const parts = m[1].split('.');
  if (parts.length !== 4) return null;
  const [id, gen, exp, sig] = parts;
  if (Number(exp) < Date.now()) return null;
  if (!safeEqual(sig, await hmac(env.SESSION_SECRET, `${id}.${gen}.${exp}`))) return null;
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(Number(id)).first();
  if (!user || String(user.session_gen) !== gen) return null;
  return user;
}

async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true;
  if (typeof token !== 'string' || !token) return false;
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));
  return !!data.success;
}

// ---------- push ----------

function vapidKeys(env) {
  return { publicKey: env.VAPID_PUBLIC_KEY, privateJwk: JSON.parse(env.VAPID_PRIVATE_JWK), subject: env.SITE_URL };
}

async function pushToUser(env, userId, payload) {
  const { results } = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?')
    .bind(userId).all();
  const keys = vapidKeys(env);
  let sent = 0;
  const errors = [];
  for (const sub of results) {
    try {
      const res = await sendPush(sub, payload, keys);
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(sub.endpoint).run();
      } else if (res.ok) {
        sent++;
      } else {
        errors.push(`${res.status} ${(await res.text()).slice(0, 200)}`);
      }
    } catch (e) {
      errors.push(String(e).slice(0, 200));
    }
  }
  return { sent, total: results.length, errors };
}

async function runReminders(env) {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    'SELECT id, user_id, send_at, payload FROM reminders WHERE send_at <= ? ORDER BY send_at LIMIT 500').bind(now).all();
  for (const r of results) {
    // Delete first so a reminder is never sent twice.
    const del = await env.DB.prepare('DELETE FROM reminders WHERE id = ?').bind(r.id).run();
    if (!del.meta.changes) continue;
    if (now - r.send_at > 6 * 3600 * 1000) continue; // too stale to be useful
    await pushToUser(env, r.user_id, { enc: r.payload });
  }
  await env.DB.prepare('DELETE FROM rate_limits WHERE reset_at < ?').bind(now).run();
}

// ---------- API ----------

async function readJson(request) {
  if (!(request.headers.get('Content-Type') || '').includes('application/json')) return null;
  try { return await request.json(); } catch { return null; }
}

function validReminders(list) {
  if (!Array.isArray(list) || list.length > MAX_REMINDERS) return null;
  const out = [];
  for (const r of list) {
    if (!r || !Number.isFinite(r.sendAt) || !b64ok(r.payload, 2048)) return null;
    if (r.sendAt < Date.now() - DAY_MS || r.sendAt > Date.now() + 400 * DAY_MS) continue;
    out.push({ sendAt: Math.floor(r.sendAt), payload: r.payload });
  }
  return out;
}

function replaceRemindersStmts(env, userId, reminders) {
  const stmts = [env.DB.prepare('DELETE FROM reminders WHERE user_id = ?').bind(userId)];
  for (const r of reminders) {
    stmts.push(env.DB.prepare('INSERT INTO reminders (user_id, send_at, payload) VALUES (?, ?, ?)')
      .bind(userId, r.sendAt, r.payload));
  }
  return stmts;
}

const accountData = (u) => ({
  username: u.username,
  kdfSalt: u.kdf_salt,
  wrappedDekPw: u.wrapped_dek_pw,
  vault: u.vault,
  vaultVersion: u.vault_version,
});

async function handleApi(request, env, url, ctx) {
  const { method } = request;
  const path = url.pathname.slice(BASE.length);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  const body = method === 'GET' ? {} : await readJson(request);
  if (body === null) return json({ error: 'Expected JSON' }, 400);

  if (path === '/api/config' && method === 'GET') {
    return json({ vapidPublicKey: env.VAPID_PUBLIC_KEY, turnstileSiteKey: env.TURNSTILE_SITE_KEY || null });
  }

  if (path === '/api/prelogin' && method === 'POST') {
    const username = normUsername(body.username);
    if (!username) return json({ error: 'Invalid username' }, 400);
    const u = await env.DB.prepare('SELECT kdf_salt FROM users WHERE username = ?').bind(username).first();
    return json({ kdfSalt: u ? u.kdf_salt : await fakeSalt(env, username, 'kdf') });
  }

  if (path === '/api/signup' && method === 'POST') {
    if (!(await rateLimit(env, `signup:${ip}`, 5, 86400))) return json({ error: 'Too many sign-ups. Try again tomorrow.' }, 429);
    if (!(await verifyTurnstile(env, body.turnstileToken, ip))) return json({ error: 'Human check failed. Please try again.' }, 400);
    const username = normUsername(body.username);
    if (!username) return json({ error: 'Username must be 3–32 letters, numbers, dots, dashes or underscores' }, 400);
    const f = body;
    if (![f.kdfSalt, f.authKey, f.rcKdfSalt, f.rcAuthKey].every((v) => b64ok(v, 64)) ||
        ![f.wrappedDekPw, f.wrappedDekRc].every((v) => b64ok(v, 256)) || !b64ok(f.vault, MAX_VAULT)) {
      return json({ error: 'Invalid sign-up data' }, 400);
    }
    const authSalt = newSalt();
    const rcAuthSalt = newSalt();
    try {
      const res = await env.DB.prepare(
        `INSERT INTO users (username, kdf_salt, auth_hash, auth_salt, wrapped_dek_pw,
           rc_kdf_salt, rc_auth_hash, rc_auth_salt, wrapped_dek_rc, vault)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(username, f.kdfSalt, await hashKey(f.authKey, authSalt), authSalt, f.wrappedDekPw,
          f.rcKdfSalt, await hashKey(f.rcAuthKey, rcAuthSalt), rcAuthSalt, f.wrappedDekRc, f.vault).run();
      const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(res.meta.last_row_id).first();
      return json({ ok: true, ...accountData(user) }, 200, { 'Set-Cookie': sessionCookie(await makeSession(env, user)) });
    } catch (e) {
      if (String(e).includes('UNIQUE')) return json({ error: 'That username is taken' }, 400);
      throw e;
    }
  }

  if (path === '/api/login' && method === 'POST') {
    const username = normUsername(body.username);
    if (!username || !b64ok(body.authKey, 64)) return json({ error: 'Wrong username or password' }, 401);
    if (!(await rateLimit(env, `login:${username}`, 10, 900)) || !(await rateLimit(env, `loginip:${ip}`, 40, 900))) {
      return json({ error: 'Too many attempts. Wait 15 minutes and try again.' }, 429);
    }
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
    const ok = user && safeEqual(await hashKey(body.authKey, user.auth_salt), user.auth_hash);
    if (!ok) return json({ error: 'Wrong username or password' }, 401);
    return json({ ok: true, ...accountData(user) }, 200, { 'Set-Cookie': sessionCookie(await makeSession(env, user)) });
  }

  if (path === '/api/recover/start' && method === 'POST') {
    const username = normUsername(body.username);
    if (!username) return json({ error: 'Invalid username' }, 400);
    if (!(await rateLimit(env, `recover:${username}`, 10, 3600))) return json({ error: 'Too many attempts. Try again later.' }, 429);
    const u = await env.DB.prepare('SELECT rc_kdf_salt FROM users WHERE username = ?').bind(username).first();
    return json({ rcKdfSalt: u ? u.rc_kdf_salt : await fakeSalt(env, username, 'rc') });
  }

  if (path === '/api/recover/finish' && method === 'POST') {
    const username = normUsername(body.username);
    if (!username || !b64ok(body.rcAuthKey, 64)) return json({ error: 'Wrong username or recovery code' }, 401);
    if (!(await rateLimit(env, `recover2:${username}`, 10, 3600))) return json({ error: 'Too many attempts. Try again later.' }, 429);
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
    if (!user || !safeEqual(await hashKey(body.rcAuthKey, user.rc_auth_salt), user.rc_auth_hash)) {
      return json({ error: 'Wrong username or recovery code' }, 401);
    }
    // Step 1: prove the code, get the recovery-wrapped key. Step 2 (with newPassword fields): set new password.
    if (!body.authKey) return json({ ok: true, wrappedDekRc: user.wrapped_dek_rc });
    if (!b64ok(body.kdfSalt, 64) || !b64ok(body.authKey, 64) || !b64ok(body.wrappedDekPw, 256)) {
      return json({ error: 'Invalid data' }, 400);
    }
    const authSalt = newSalt();
    await env.DB.prepare(
      'UPDATE users SET kdf_salt = ?, auth_hash = ?, auth_salt = ?, wrapped_dek_pw = ?, session_gen = session_gen + 1 WHERE id = ?')
      .bind(body.kdfSalt, await hashKey(body.authKey, authSalt), authSalt, body.wrappedDekPw, user.id).run();
    const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
    return json({ ok: true, ...accountData(fresh) }, 200, { 'Set-Cookie': sessionCookie(await makeSession(env, fresh)) });
  }

  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }

  // ----- logged-in routes -----
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not logged in' }, 401);

  if (path === '/api/me' && method === 'GET') {
    const subs = await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?').bind(user.id).first();
    return json({ ...accountData(user), subscriptions: subs?.n || 0 });
  }

  if (path === '/api/vault' && method === 'PUT') {
    if (!b64ok(body.vault, MAX_VAULT)) return json({ error: 'Invalid data' }, 400);
    const reminders = validReminders(body.reminders || []);
    if (!reminders) return json({ error: 'Invalid reminders' }, 400);
    const res = await env.DB.prepare('UPDATE users SET vault = ?, vault_version = vault_version + 1 WHERE id = ? AND vault_version = ?')
      .bind(body.vault, user.id, Number(body.baseVersion)).run();
    if (!res.meta.changes) {
      const cur = await env.DB.prepare('SELECT vault, vault_version FROM users WHERE id = ?').bind(user.id).first();
      return json({ error: 'conflict', vault: cur.vault, vaultVersion: cur.vault_version }, 409);
    }
    await env.DB.batch(replaceRemindersStmts(env, user.id, reminders));
    return json({ ok: true, vaultVersion: Number(body.baseVersion) + 1 });
  }

  if (path === '/api/reminders' && method === 'PUT') {
    const reminders = validReminders(body.reminders || []);
    if (!reminders) return json({ error: 'Invalid reminders' }, 400);
    await env.DB.batch(replaceRemindersStmts(env, user.id, reminders));
    return json({ ok: true });
  }

  if (path === '/api/password' && method === 'PUT') {
    if (!b64ok(body.currentAuthKey, 64) || !safeEqual(await hashKey(body.currentAuthKey, user.auth_salt), user.auth_hash)) {
      return json({ error: 'Current password is wrong' }, 403);
    }
    if (!b64ok(body.kdfSalt, 64) || !b64ok(body.authKey, 64) || !b64ok(body.wrappedDekPw, 256)) {
      return json({ error: 'Invalid data' }, 400);
    }
    const authSalt = newSalt();
    await env.DB.prepare(
      'UPDATE users SET kdf_salt = ?, auth_hash = ?, auth_salt = ?, wrapped_dek_pw = ?, session_gen = session_gen + 1 WHERE id = ?')
      .bind(body.kdfSalt, await hashKey(body.authKey, authSalt), authSalt, body.wrappedDekPw, user.id).run();
    const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(await makeSession(env, fresh)) });
  }

  if (path === '/api/account' && method === 'DELETE') {
    // Only a logged-in session is needed; typing the username guards against accidents.
    if (String(body.confirm || '').trim().toLowerCase() !== user.username) {
      return json({ error: 'Type your username exactly to confirm' }, 400);
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM reminders WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
    ]);
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }

  if (path === '/api/subscribe' && method === 'POST') {
    const sub = body.subscription || {};
    const { endpoint } = sub;
    const p256dh = sub.keys?.p256dh;
    const auth = sub.keys?.auth;
    if (typeof endpoint !== 'string' || !endpoint.startsWith('https://') || endpoint.length > 1024 || !b64ok(p256dh, 128) || !b64ok(auth, 64)) {
      return json({ error: 'Invalid subscription' }, 400);
    }
    await env.DB.prepare(
      'INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth')
      .bind(endpoint, user.id, p256dh, auth).run();
    return json({ ok: true });
  }

  if (path === '/api/unsubscribe' && method === 'POST') {
    if (typeof body.endpoint === 'string') {
      await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').bind(body.endpoint, user.id).run();
    }
    return json({ ok: true });
  }

  if (path === '/api/test-push' && method === 'POST') {
    if (!(await rateLimit(env, `test:${user.id}`, 10, 3600))) return json({ error: 'Too many test notifications. Try later.' }, 429);
    // Optional preview of the user's own (encrypted) wording; otherwise a plain test.
    const payload = b64ok(body.payload, 2048) ? { enc: body.payload } : { title: 'Test notification', body: 'Reminders are working.' };
    const r = await pushToUser(env, user.id, payload);
    return json(r, r.sent ? 200 : 500);
  }

  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === BASE) {
      return Response.redirect(`${url.origin}${BASE}/`, 302);
    }
    if (url.pathname.startsWith(`${BASE}/api/`)) {
      try {
        return await handleApi(request, env, url, ctx);
      } catch (e) {
        console.error(e);
        return json({ error: 'Server error' }, 500);
      }
    }
    return new Response('Not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runReminders(env));
  },
};

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptPayload, sendPush, b64urlEncode, b64urlDecode } from '../src/webpush.js';
import * as C from '../public/period-tracker/crypto.js';

const subtle = crypto.subtle;
const hmac = async (k, d) => new Uint8Array(await subtle.sign('HMAC', await subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), d));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const te = new TextEncoder();

// Independent RFC 8291 decryption, acting as the browser.
async function uaDecrypt(body, uaKeys, uaPublic, authSecret) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const ct = body.slice(21 + idlen);
  const asKey = await subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: asKey }, uaKeys.privateKey, 256));
  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, cat(te.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const pt = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ct));
  assert.equal(pt[pt.length - 1], 2, 'last-record delimiter');
  return new TextDecoder().decode(pt.slice(0, -1));
}

test('web push payload decrypts per RFC 8291', async () => {
  const ua = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaPublic = new Uint8Array(await subtle.exportKey('raw', ua.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const msg = JSON.stringify({ enc: 'hello-world' });
  const body = await encryptPayload(msg, b64urlEncode(uaPublic), b64urlEncode(auth));
  assert.equal(new DataView(body.buffer).getUint32(16), 4096);
  assert.equal(await uaDecrypt(body, ua, uaPublic, auth), msg);
});

test('VAPID JWT verifies with the public key', async () => {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await subtle.exportKey('jwk', kp.privateKey);
  const pub = b64urlEncode(await subtle.exportKey('raw', kp.publicKey));
  const ua = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const sub = { endpoint: 'https://web.push.apple.com/abc', p256dh: b64urlEncode(await subtle.exportKey('raw', ua.publicKey)), auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))) };
  let captured;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { captured = { url, opts }; return new Response(null, { status: 201 }); };
  try { await sendPush(sub, { title: 't' }, { publicKey: pub, privateJwk: jwk, subject: 'https://jadenaguilon.com' }); }
  finally { globalThis.fetch = realFetch; }
  const m = captured.opts.headers.Authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.ok(m);
  assert.equal(m[2], pub);
  const [h, c, s] = m[1].split('.');
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(c)));
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'https://jadenaguilon.com');
  const ok = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, kp.publicKey, b64urlDecode(s), te.encode(`${h}.${c}`));
  assert.ok(ok, 'signature valid');
});

test('account: password and recovery code both unlock the same data', async () => {
  const { recoveryCode, dek, fields } = await C.createAccount('correct horse battery');
  const vault = await C.encryptJson(dek, { periods: [{ start: '2026-11-20' }] });

  const pw = await C.deriveKeys('correct horse battery', fields.kdfSalt, C.PW_ITERATIONS);
  assert.equal(pw.authKey, fields.authKey);
  const a = await C.unwrapDek(pw.kek, fields.wrappedDekPw);
  assert.deepEqual(await C.decryptJson(a.key, vault), { periods: [{ start: '2026-11-20' }] });

  const rc = await C.deriveKeys(C.normRecoveryCode(recoveryCode.toLowerCase()), fields.rcKdfSalt, C.RC_ITERATIONS);
  assert.equal(rc.authKey, fields.rcAuthKey);
  const b = await C.unwrapDek(rc.kek, fields.wrappedDekRc);
  assert.deepEqual(await C.decryptJson(b.key, vault), { periods: [{ start: '2026-11-20' }] });

  // wrong password fails
  const bad = await C.deriveKeys('wrong', fields.kdfSalt, C.PW_ITERATIONS);
  assert.notEqual(bad.authKey, fields.authKey);
  await assert.rejects(C.unwrapDek(bad.kek, fields.wrappedDekPw));

  // re-wrap for a new password keeps the data readable
  const nf = await C.rewrapForPassword(b.raw, 'new password 123');
  const np = await C.deriveKeys('new password 123', nf.kdfSalt, C.PW_ITERATIONS);
  const c = await C.unwrapDek(np.kek, nf.wrappedDekPw);
  assert.deepEqual(await C.decryptJson(c.key, vault), { periods: [{ start: '2026-11-20' }] });
  // the login key reveals nothing usable as the encryption key
  assert.notEqual(np.authKey, C.b64e(c.raw));
});

test('recovery codes are 24 chars from an unambiguous alphabet', () => {
  const code = C.newRecoveryCode();
  assert.match(code, /^([A-HJ-NP-Z2-9]{4}-){5}[A-HJ-NP-Z2-9]{4}$/);
});

// Client-side encryption. Everything personal is encrypted here before it leaves the device.
//
// password --PBKDF2(600k)--> 64 bytes: [0..32) key-encryption key, [32..64) login key (sent to server)
// recovery code --PBKDF2(100k)--> same split
// A random 256-bit data key (DEK) encrypts the vault; it is stored on the server only in
// wrapped (encrypted) form, once under the password key and once under the recovery key.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const PW_ITERATIONS = 600000;
export const RC_ITERATIONS = 100000;

export function b64e(bytes) {
  let s = '';
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64d(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const newSalt = () => b64e(randomBytes(16));

export async function deriveKeys(secret, saltB64, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64d(saltB64), iterations }, base, 512));
  const kek = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { kek, authKey: b64e(bits.slice(32)) };
}

export async function aesEncrypt(key, bytes) {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64e(out);
}

export async function aesDecrypt(key, b64) {
  const data = b64d(b64);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, key, data.slice(12)));
}

// The DEK is imported non-extractable, so code on the page can use it but never read it out.
export const importDek = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

export const encryptJson = async (key, obj) => aesEncrypt(key, enc.encode(JSON.stringify(obj)));
export const decryptJson = async (key, b64) => JSON.parse(dec.decode(await aesDecrypt(key, b64)));

const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid confusion

export function newRecoveryCode() {
  const bytes = randomBytes(24);
  let s = '';
  for (const b of bytes) s += B32[b & 31];
  return s.match(/.{4}/g).join('-'); // 24 chars × 5 bits = 120 bits
}

export const normRecoveryCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// ----- account flows -----

export async function createAccount(password) {
  const dekRaw = randomBytes(32);
  const recoveryCode = newRecoveryCode();
  const kdfSalt = newSalt();
  const rcKdfSalt = newSalt();
  const pw = await deriveKeys(password, kdfSalt, PW_ITERATIONS);
  const rc = await deriveKeys(normRecoveryCode(recoveryCode), rcKdfSalt, RC_ITERATIONS);
  const dek = await importDek(dekRaw);
  return {
    recoveryCode,
    dek,
    fields: {
      kdfSalt,
      authKey: pw.authKey,
      wrappedDekPw: await aesEncrypt(pw.kek, dekRaw),
      rcKdfSalt,
      rcAuthKey: rc.authKey,
      wrappedDekRc: await aesEncrypt(rc.kek, dekRaw),
    },
  };
}

// Unwraps the DEK with a key-encryption key, returning both the raw bytes and the usable key.
export async function unwrapDek(kek, wrapped) {
  const raw = await aesDecrypt(kek, wrapped);
  return { raw, key: await importDek(raw) };
}

// New password fields for an existing DEK (used by change-password and recovery).
export async function rewrapForPassword(dekRaw, newPassword) {
  const kdfSalt = newSalt();
  const pw = await deriveKeys(newPassword, kdfSalt, PW_ITERATIONS);
  return { kdfSalt, authKey: pw.authKey, wrappedDekPw: await aesEncrypt(pw.kek, dekRaw) };
}

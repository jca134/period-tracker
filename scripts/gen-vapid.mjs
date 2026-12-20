// Generates a VAPID key pair for push notifications.
// Writes the private key to secrets/vapid-private.json (gitignored) and prints the public key.
import { mkdirSync, writeFileSync } from 'node:fs';
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
const pub = Buffer.from(raw).toString('base64url');
mkdirSync('secrets', { recursive: true });
writeFileSync('secrets/vapid-private.json', JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }));
console.log(pub);

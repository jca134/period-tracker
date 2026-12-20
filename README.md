# Period Tracker

A private period and cycle tracker built as an installable web app (PWA). It runs on a Cloudflare Worker with a D1 database, and anyone can create an account. It is served at `/period-tracker/` on jadenaguilon.com.

Features: on-device encrypted accounts with a recovery code, period logging (start, end, notes), cycle and period predictions, fertile window and ovulation estimates, a calendar, history and cycle statistics, push reminders, CSV export and account deletion.

Predictions are estimates, not medical advice or birth control.

## Privacy model

- Each user's periods, notes and settings are encrypted **on their device** (AES-256-GCM) with a random data key.
- The data key is stored on the server only in encrypted form: once locked with the user's password (PBKDF2, 600k rounds) and once with their recovery code.
- The password never leaves the device. The server receives a separate derived login key and stores only a hash of it.
- Reminder text is encrypted too. The service worker decrypts it on the device when a notification arrives.
- **What the server can see:** usernames, encrypted blobs, and the times reminders are scheduled (which roughly hints at cycle timing).
- If someone loses both their password and recovery code, their data is unrecoverable. This is by design.
- Vaults written by older versions of the app load fine; unknown fields are ignored and dropped on the next save.

## Layout

| Path | What it is |
|---|---|
| `src/index.js` | Worker: API, sessions, rate limits and the cron job that sends due reminders |
| `src/webpush.js` | Web Push encryption and VAPID signing (no dependencies) |
| `public/period-tracker/` | The app (HTML, CSS, JS), service worker, manifest and icons, served at `/period-tracker/` |
| `public/period-tracker/crypto.js` | All client-side encryption |
| `public/_headers` | Security headers (CSP and others) |
| `migrations/` | D1 schema |
| `scripts/` | VAPID key generation, icon generation |
| `test/` | Unit tests (`npm test`) |

## Local development

```sh
npm install --no-save wrangler            # or use npx
echo 'SESSION_SECRET=dev-secret' > .dev.vars
npx wrangler d1 migrations apply period-tracker-pro --local
npx wrangler dev --port 8799 --test-scheduled
```

Open http://localhost:8799/period-tracker/. Run unit tests with `npm test`.

For local development without a Turnstile secret, sign-up skips the human check.

## Deploying

Set SITE_URL to your public origin and supply your own Turnstile site key if enabled.

The Worker has no routes of its own. The main site forwards `/period-tracker` to it through a service binding.

1. Create the database and put its id in `wrangler.toml` (`database_id`):
   ```sh
   npx wrangler d1 create period-tracker-pro
   ```
2. Apply migrations:
   ```sh
   npm run migrate
   ```
3. Generate push keys. This prints the public key and writes the private key to `secrets/vapid-private.json`:
   ```sh
   node scripts/gen-vapid.mjs
   ```
   Put the public key in `wrangler.toml` as `VAPID_PUBLIC_KEY`.
4. Set the secrets:
   ```sh
   openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
   npx wrangler secret put VAPID_PRIVATE_JWK < secrets/vapid-private.json
   npx wrangler secret put TURNSTILE_SECRET
   ```
5. Deploy:
   ```sh
   npx wrangler deploy
   ```

Changing the VAPID keys breaks existing notification subscriptions, and changing `SESSION_SECRET` signs everyone out.

## Icons

`python3 scripts/make_icons.py` redraws the app icons (requires Pillow).


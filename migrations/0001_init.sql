-- The server never sees period data or passwords. It stores:
--  * a hash of a login key derived on the phone from the password
--  * the user's data key, encrypted with password- and recovery-derived keys
--  * the encrypted data ("vault") and reminder times with encrypted text
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  kdf_salt TEXT NOT NULL,
  auth_hash TEXT NOT NULL,
  auth_salt TEXT NOT NULL,
  wrapped_dek_pw TEXT NOT NULL,
  rc_kdf_salt TEXT NOT NULL,
  rc_auth_hash TEXT NOT NULL,
  rc_auth_salt TEXT NOT NULL,
  wrapped_dek_rc TEXT NOT NULL,
  vault TEXT NOT NULL,
  vault_version INTEGER NOT NULL DEFAULT 1,
  session_gen INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  send_at INTEGER NOT NULL,      -- unix ms
  payload TEXT NOT NULL           -- encrypted on the phone
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(send_at);
CREATE INDEX IF NOT EXISTS idx_reminders_user ON reminders(user_id);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

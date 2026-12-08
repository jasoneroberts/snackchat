-- Keeping accounts safe (worker/lib/accountSafety.ts): a recovery email for
-- resetting a forgotten PIN, and the devices each person has signed in on, so
-- a sign-in somewhere new can be flagged.

-- A confirmed address only. An address waiting for its confirm link lives in
-- recovery_tokens until the link is opened, so nothing unconfirmed is ever used.
ALTER TABLE users ADD COLUMN recovery_email TEXT;

-- One-time links: 'confirm' proves you own a new recovery email, 'reset' sets
-- a new PIN. Only the SHA-256 of the link's token is kept (like sessions).
-- email is where the link went; a reset link stops working if the recovery
-- email has changed since.
CREATE TABLE recovery_tokens (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     TEXT NOT NULL CHECK (purpose IN ('confirm', 'reset')),
  email       TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX recovery_tokens_user ON recovery_tokens(user_id, purpose);

-- Browsers each person has used. device_hash is the SHA-256 of the
-- sc_device cookie; label is a rough description like "iPhone, Safari, near Leeds".
CREATE TABLE known_devices (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_hash  TEXT NOT NULL,
  label        TEXT NOT NULL,
  first_seen   INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_hash)
);

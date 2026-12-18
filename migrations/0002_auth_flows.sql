CREATE TABLE google_web_attempts (
  id_hash TEXT PRIMARY KEY NOT NULL,
  state TEXT NOT NULL,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  sign_out_others INTEGER NOT NULL DEFAULT 0 CHECK (sign_out_others IN (0, 1))
);

CREATE INDEX google_web_attempts_expires_at ON google_web_attempts (expires_at);
CREATE UNIQUE INDEX google_web_attempts_state ON google_web_attempts (state);

CREATE TABLE google_code_claims (
  code_hash TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX google_code_claims_expires_at ON google_code_claims (expires_at);

ALTER TABLE magic_link_flows ADD COLUMN link_digest TEXT;

CREATE TABLE otp_login_flows (
  id_hash TEXT PRIMARY KEY NOT NULL,
  attempt_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX otp_login_flows_expires_at ON otp_login_flows (expires_at);

CREATE TABLE email_changes (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  old_email TEXT COLLATE NOCASE NOT NULL,
  new_email TEXT COLLATE NOCASE,
  expires_at INTEGER NOT NULL,
  current_attempt_id TEXT,
  current_code_verifier TEXT,
  current_platform TEXT CHECK (current_platform IN ('web', 'native')),
  current_verified_at INTEGER,
  new_attempt_id TEXT,
  new_code_verifier TEXT,
  new_platform TEXT CHECK (new_platform IN ('web', 'native')),
  new_verified_at INTEGER,
  lock_id TEXT,
  lock_expires_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX email_changes_expires_at ON email_changes(expires_at);

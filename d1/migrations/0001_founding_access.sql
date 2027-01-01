-- Flyig Founding Access — Cloudflare D1 (SQLite) Schema
-- Version: 0001
-- Preserves parity with Supabase PostgreSQL schema while enforcing atomic
-- single-use guarantees, rate limiting, and concurrency safety in SQLite/D1.

-- 1. Founding member registrations
CREATE TABLE IF NOT EXISTS founding_registrations (
  id TEXT PRIMARY KEY,
  email_normalized TEXT NOT NULL UNIQUE,
  email_display TEXT NOT NULL,
  full_name TEXT NOT NULL,
  occupation TEXT,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'verified', 'redeemed')),
  verified_at TEXT,
  deadline_eligible INTEGER NOT NULL DEFAULT 0
    CHECK (deadline_eligible IN (0, 1)),
  benefit_terms_version TEXT NOT NULL DEFAULT 'v1-founding-fair-use',
  access_code_hash TEXT UNIQUE,
  access_code_last4 TEXT,
  access_code_issued_at TEXT,
  email_delivery_status TEXT NOT NULL DEFAULT 'not_sent'
    CHECK (email_delivery_status IN ('not_sent', 'sent', 'failed')),
  email_delivery_provider TEXT,
  email_delivery_error TEXT,
  email_sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_founding_registrations_status
  ON founding_registrations (status);

CREATE INDEX IF NOT EXISTS idx_founding_registrations_created_at
  ON founding_registrations (created_at DESC);

-- 2. Email OTP challenges (HMAC-SHA256 hashed at rest; never stores plaintext OTP)
CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY,
  registration_id TEXT NOT NULL
    REFERENCES founding_registrations(id) ON DELETE CASCADE,
  email_normalized TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  consumed_at TEXT,
  requested_ip_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_otp_challenges_reg_created
  ON otp_challenges (registration_id, created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_otp_challenges_email_created
  ON otp_challenges (email_normalized, created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_otp_challenges_expires_ms
  ON otp_challenges (expires_at_ms);

-- 3. Shared D1-backed sliding-window rate limits
CREATE TABLE IF NOT EXISTS rate_limit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_events_lookup
  ON rate_limit_events (scope, key_hash, created_at_ms DESC);

-- 4. Single-use redemption audit table (strictly one redemption per registration)
CREATE TABLE IF NOT EXISTS founding_redemptions (
  id TEXT PRIMARY KEY,
  registration_id TEXT NOT NULL UNIQUE
    REFERENCES founding_registrations(id) ON DELETE RESTRICT,
  verified_account_id TEXT NOT NULL,
  verified_email_normalized TEXT NOT NULL,
  redeemed_at TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_founding_redemptions_email
  ON founding_redemptions (verified_email_normalized);

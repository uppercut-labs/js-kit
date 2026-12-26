-- One row for each API token, for SQLite and Cloudflare D1. The token itself is never here:
-- token_digest is its SHA-256, or its HMAC-SHA-256 when the application has a pepper. Times are ISO
-- text in UTC with milliseconds, which sorts in time order.
CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY NOT NULL CHECK (id <> ''),
  owner_id TEXT NOT NULL CHECK (owner_id <> ''),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  kind TEXT,
  token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
  hint TEXT NOT NULL,
  scopes TEXT NOT NULL CHECK (json_type(scopes) = 'array'),
  created_at TEXT NOT NULL,
  expires_at TEXT CHECK (expires_at > created_at),
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE INDEX api_tokens_by_owner ON api_tokens (owner_id, created_at);

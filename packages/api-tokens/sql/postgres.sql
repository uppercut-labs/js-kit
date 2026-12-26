-- One row for each API token. The token itself is never here: token_digest is its SHA-256, or its
-- HMAC-SHA-256 when the application has a pepper.
CREATE TABLE api_tokens (
  id text PRIMARY KEY CHECK (id <> ''),
  owner_id text NOT NULL CHECK (owner_id <> ''),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  kind text,
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  hint text NOT NULL,
  scopes jsonb NOT NULL CHECK (jsonb_typeof(scopes) = 'array'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz CHECK (expires_at > created_at),
  revoked_at timestamptz,
  last_used_at timestamptz
);
CREATE INDEX api_tokens_by_owner ON api_tokens (owner_id, created_at);

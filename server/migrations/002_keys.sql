CREATE TABLE api_keys (
 id UUID PRIMARY KEY,
 name TEXT NOT NULL,
 digest TEXT UNIQUE NOT NULL,
 revoked BOOLEAN NOT NULL DEFAULT false
);
ALTER TABLE jobs ADD COLUMN key_id UUID REFERENCES api_keys(id);
CREATE TABLE submissions (
 id UUID PRIMARY KEY,
 key_id UUID NOT NULL REFERENCES api_keys(id),
 duration_ms BIGINT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX submissions_key_time ON submissions(key_id, created_at);

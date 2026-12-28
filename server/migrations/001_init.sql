-- Owns clips and quotas. Its devices each have their own key.
CREATE TABLE accounts (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- When the worker last started one of its jobs. Accounts take turns.
    last_served_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);

CREATE TABLE api_keys (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    digest TEXT UNIQUE NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX api_keys_account ON api_keys(account_id);

-- Each adds one key to its account.
CREATE TABLE invites (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    digest TEXT UNIQUE NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked BOOLEAN NOT NULL DEFAULT false,
    -- The key it was redeemed for.
    key_id UUID UNIQUE REFERENCES api_keys(id)
);
CREATE INDEX invites_account_time ON invites(account_id, created_at);

-- Work in progress. A finished job is replaced by a clip with the same ID.
CREATE TABLE jobs (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    url TEXT NOT NULL,
    start_ms BIGINT NOT NULL,
    end_ms BIGINT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('video', 'audio')),
    title TEXT,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'failed')),
    phase TEXT NOT NULL DEFAULT 'queued',
    progress DOUBLE PRECISION,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    failed_at TIMESTAMPTZ
);
CREATE INDEX jobs_queue ON jobs(created_at) WHERE state = 'queued';
CREATE INDEX jobs_account ON jobs(account_id);

CREATE TABLE clips (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    url TEXT NOT NULL,
    start_ms BIGINT NOT NULL,
    end_ms BIGINT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('video', 'audio')),
    title TEXT,
    bytes BIGINT NOT NULL,
    -- JPEG shown in link previews.
    thumbnail BYTEA,
    created_at TIMESTAMPTZ NOT NULL,
    views BIGINT NOT NULL DEFAULT 0,
    -- Not indexed: that would make every view update all indexes.
    last_viewed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX clips_account ON clips(account_id);

-- Clips are stored in 1 MiB chunks, so neither side holds a whole clip in memory.
CREATE TABLE clip_chunks (
    clip_id UUID NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    content BYTEA NOT NULL,
    PRIMARY KEY (clip_id, n)
);
-- Media does not compress, and uncompressed values allow cheap partial reads.
ALTER TABLE clip_chunks ALTER COLUMN content SET STORAGE EXTERNAL;

-- Kept apart from jobs, so deleting a clip does not refund its quota.
CREATE TABLE submissions (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    duration_ms BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX submissions_account_time ON submissions(account_id, created_at);

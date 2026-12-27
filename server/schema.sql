-- Applied once, to an empty database.
CREATE TABLE api_keys (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    digest TEXT UNIQUE NOT NULL,
    revoked BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE jobs (
    id UUID PRIMARY KEY,
    key_id UUID REFERENCES api_keys(id),
    url TEXT NOT NULL,
    start_ms BIGINT NOT NULL,
    end_ms BIGINT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('video', 'compatible', 'audio')),
    title TEXT,
    -- Titles stay private unless the creator shows them on the share page.
    share_title BOOLEAN NOT NULL DEFAULT false,
    state TEXT NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'running', 'completed', 'failed')),
    phase TEXT NOT NULL DEFAULT 'queued',
    progress DOUBLE PRECISION,
    error TEXT,
    clip_bytes BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ
);
CREATE INDEX jobs_queue ON jobs(created_at) WHERE state = 'queued';
CREATE INDEX jobs_expiry ON jobs(expires_at);
CREATE INDEX jobs_key_time ON jobs(key_id, created_at DESC);

-- Clips are stored in 1 MiB chunks, so neither side holds a whole clip in memory.
CREATE TABLE clip_chunks (
    job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    content BYTEA NOT NULL,
    PRIMARY KEY (job_id, n)
);
-- Media does not compress, and uncompressed values allow cheap partial reads.
ALTER TABLE clip_chunks ALTER COLUMN content SET STORAGE EXTERNAL;

-- Kept apart from jobs, so deleting a clip does not refund its quota.
CREATE TABLE submissions (
    id UUID PRIMARY KEY,
    key_id UUID NOT NULL REFERENCES api_keys(id),
    duration_ms BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX submissions_key_time ON submissions(key_id, created_at);

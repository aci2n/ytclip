CREATE TABLE api_keys (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    digest TEXT UNIQUE NOT NULL,
    revoked BOOLEAN NOT NULL DEFAULT false,
    -- When the worker last started one of its jobs. Keys take turns.
    last_served_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);

-- Work in progress. A finished job is replaced by a clip with the same ID.
CREATE TABLE jobs (
    id UUID PRIMARY KEY,
    key_id UUID NOT NULL REFERENCES api_keys(id),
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
CREATE INDEX jobs_key ON jobs(key_id);

CREATE TABLE clips (
    id UUID PRIMARY KEY,
    key_id UUID NOT NULL REFERENCES api_keys(id),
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
CREATE INDEX clips_key ON clips(key_id);

-- Clips are stored in 1 MiB chunks, so neither side holds a whole clip in memory.
CREATE TABLE clip_chunks (
    clip_id UUID NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    content BYTEA NOT NULL,
    PRIMARY KEY (clip_id, n)
);
-- Media does not compress, and uncompressed values allow cheap partial reads.
ALTER TABLE clip_chunks ALTER COLUMN content SET STORAGE EXTERNAL;
-- Reuse the space of deleted clips soon. By default, a fifth of the table can wait.
ALTER TABLE clip_chunks SET (
    autovacuum_vacuum_scale_factor = 0.02,
    toast.autovacuum_vacuum_scale_factor = 0.02
);

-- Kept apart from jobs, so deleting a clip does not refund its quota.
CREATE TABLE submissions (
    id UUID PRIMARY KEY,
    key_id UUID NOT NULL REFERENCES api_keys(id),
    duration_ms BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX submissions_key_time ON submissions(key_id, created_at);

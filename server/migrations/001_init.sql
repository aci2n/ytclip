CREATE TABLE jobs (
 id UUID PRIMARY KEY,
 url TEXT NOT NULL,
 start_ms BIGINT NOT NULL,
 end_ms BIGINT NOT NULL,
 mode TEXT NOT NULL CHECK (mode IN ('video', 'audio')),
 precise BOOLEAN NOT NULL,
 state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
 phase TEXT NOT NULL DEFAULT 'queued',
 progress DOUBLE PRECISION,
 error TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 finished_at TIMESTAMPTZ,
 expires_at TIMESTAMPTZ
);
CREATE TABLE clips (job_id UUID PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE, content BYTEA NOT NULL);
CREATE INDEX jobs_queue ON jobs(created_at) WHERE state = 'queued';
CREATE INDEX jobs_expiry ON jobs(expires_at);

-- Store clips in 1 MiB chunks, so neither side holds a whole clip in memory.
-- Copying gigabytes can take longer than the role's statement timeout.
SET LOCAL statement_timeout = 0;
ALTER TABLE jobs ADD COLUMN clip_bytes BIGINT;
CREATE TABLE clip_chunks (
    job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    content BYTEA NOT NULL,
    PRIMARY KEY (job_id, n)
);
-- Media does not compress, and uncompressed values allow cheap partial reads.
ALTER TABLE clip_chunks ALTER COLUMN content SET STORAGE EXTERNAL;
INSERT INTO clip_chunks (job_id, n, content)
SELECT job_id, n, substring(content FROM n * 1048576 + 1 FOR 1048576)
FROM clips
CROSS JOIN LATERAL generate_series(0, (octet_length(content) - 1) / 1048576) AS n;
UPDATE jobs
SET clip_bytes = octet_length(content)
FROM clips
WHERE clips.job_id = jobs.id;
DROP TABLE clips;

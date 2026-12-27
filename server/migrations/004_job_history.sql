ALTER TABLE jobs ADD COLUMN title TEXT;
CREATE INDEX jobs_key_time ON jobs(key_id, created_at DESC);

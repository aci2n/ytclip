-- H.264, previously the "compatible" mode, is now the only video type.
UPDATE jobs SET mode = 'video' WHERE mode = 'compatible';
ALTER TABLE jobs DROP CONSTRAINT jobs_mode_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_mode_check CHECK (mode IN ('video', 'audio'));

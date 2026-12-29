DELETE FROM jobs WHERE mode = 'audio';
DELETE FROM clips WHERE mode = 'audio';

ALTER TABLE jobs DROP COLUMN mode;
ALTER TABLE clips DROP COLUMN mode;

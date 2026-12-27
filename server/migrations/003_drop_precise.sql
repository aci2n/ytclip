-- Every clip is now cut exactly without re-encoding.
ALTER TABLE jobs DROP COLUMN precise;

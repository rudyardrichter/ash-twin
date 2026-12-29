DROP INDEX tombstones_seq;
DROP TABLE tombstones;
DROP TABLE mirror_cursor;
-- The column cannot be dropped while an index reads it.
DROP INDEX notes_mirror_seq;
ALTER TABLE notes DROP COLUMN mirror_seq;

-- A server write with no user (reconciliation, a rename rewrite, title repair) leaves it as it is.
ALTER TABLE notes ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';

-- The UPDATE fires notes_fts_update on every row: a one-time FTS rebuild, as in 0010.
UPDATE notes SET updated_by = owner;

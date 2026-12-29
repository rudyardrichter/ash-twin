-- 1 for a note that its owner deleted while it was empty. A socket of the owner can create that
-- id again.
ALTER TABLE tombstones ADD COLUMN empty INTEGER NOT NULL DEFAULT 0 CHECK (empty IN (0, 1));

-- Publish/unpublish (0003) is withdrawn: the note menu keeps delete only,
-- and every query surface shows the whole corpus again. Dropping the
-- column deliberately discards any unpublished flags — that data loss is
-- the point of the rollback.
ALTER TABLE notes DROP COLUMN published;

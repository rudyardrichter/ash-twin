-- Fails while a draft's label equals another note's title or label.
DROP INDEX notes_title_unique;
CREATE UNIQUE INDEX notes_title_unique ON notes (title COLLATE NOCASE);
ALTER TABLE notes DROP COLUMN titled;

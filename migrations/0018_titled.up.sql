-- 1 when the note's doc gives it a typed title. A note without one is a draft: its `title` is a
-- label from its first line, which no link resolves to and which need not be unique.
ALTER TABLE notes ADD COLUMN titled INTEGER NOT NULL DEFAULT 0 CHECK (titled IN (0, 1));

-- Every existing title is unique and may be linked, so every row starts titled. The boot title
-- pass (Docs::title_drafts) then types each derived title into its doc, and turns a note with an
-- empty body into a draft. Deleting its stamp makes the next boot run it. The UPDATE fires
-- notes_fts_update on every row: a one-time FTS rebuild, as in 0010.
UPDATE notes SET titled = 1;
DELETE FROM index_state WHERE key = 'title_rule';

DROP INDEX notes_title_unique;
CREATE UNIQUE INDEX notes_title_unique ON notes (title COLLATE NOCASE) WHERE titled = 1;

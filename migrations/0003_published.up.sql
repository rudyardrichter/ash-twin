-- Publish state (REQUESTS.md: unpublish from the note menu). Notes are
-- born published; unpublishing flips this to 0 and nothing else — the row,
-- its body, and its FTS entry all stay intact, so the action is fully
-- reversible. Query surfaces (FTS search, client query panes) exclude
-- unpublished notes; a dedicated "show unpublished" filter is a separate,
-- later request.
ALTER TABLE notes ADD COLUMN published INTEGER NOT NULL DEFAULT 1;

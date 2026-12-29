-- A note's edit sessions: runs of its update log with no pause over 30
-- minutes. Kept as a count, since counting from the log walks all of it.
ALTER TABLE notes ADD COLUMN edit_sessions INTEGER NOT NULL DEFAULT 0;

-- Gaps are whole milliseconds: julianday's float misses 30:00 exactly.
CREATE TRIGGER edit_sessions_count AFTER INSERT ON updates
WHEN coalesce(
    (SELECT round((julianday(new.ts) - julianday(ts)) * 86400000) FROM updates
     WHERE note_id = new.note_id AND seq < new.seq
     ORDER BY seq DESC LIMIT 1),
    1800001) > 1800000
BEGIN
    UPDATE notes SET edit_sessions = edit_sessions + 1 WHERE id = new.note_id;
END;

-- The UPDATE fires notes_fts_update on every row, a one-time FTS rebuild.
UPDATE notes SET edit_sessions = (
    SELECT count(*) FROM (
        SELECT round((julianday(ts) - julianday(lag(ts) OVER (ORDER BY seq))) * 86400000) AS gap
        FROM updates WHERE note_id = notes.id)
    WHERE gap IS NULL OR gap > 1800000);

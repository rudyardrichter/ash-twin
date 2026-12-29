ALTER TABLE notes ADD COLUMN edit_sessions INTEGER NOT NULL DEFAULT 0;
UPDATE notes SET edit_sessions = (
    SELECT coalesce(sum(sessions), 0) FROM edit_sessions WHERE note_id = notes.id);

CREATE TRIGGER edit_sessions_count AFTER INSERT ON updates
WHEN coalesce(
    (SELECT round((julianday(new.ts) - julianday(ts)) * 86400000) FROM updates
     WHERE note_id = new.note_id AND seq < new.seq
     ORDER BY seq DESC LIMIT 1),
    1800001) > 1800000
BEGIN
    UPDATE notes SET edit_sessions = edit_sessions + 1 WHERE id = new.note_id;
END;

DROP TABLE edit_sessions;

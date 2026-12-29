-- A pause over 30 minutes in a person's writes starts a new session.
-- The commit path updates this table (core/src/notes.rs).
CREATE TABLE edit_sessions (
    note_id  TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    user_id  TEXT NOT NULL,          -- apert user id, separate database
    sessions INTEGER NOT NULL,
    last_at  TEXT NOT NULL,
    PRIMARY KEY (note_id, user_id)
) STRICT, WITHOUT ROWID;

-- The log names no writer, so the sessions before this go to the owner.
INSERT INTO edit_sessions (note_id, user_id, sessions, last_at)
SELECT id, owner, edit_sessions,
       (SELECT ts FROM updates WHERE note_id = notes.id ORDER BY seq DESC LIMIT 1)
FROM notes WHERE edit_sessions > 0;

DROP TRIGGER edit_sessions_count;
ALTER TABLE notes DROP COLUMN edit_sessions;

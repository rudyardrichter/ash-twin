-- Who besides a note's owner may read it. Rows are permanent: nothing
-- recomputes visibility at read time, and no row ever names the note's owner.
CREATE TABLE note_access (
    note_id      TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL,          -- apert user id, separate database
    via          TEXT NOT NULL CHECK (via IN ('link', 'follow', 'palette', 'answer')),
    from_note_id TEXT REFERENCES notes (id) ON DELETE SET NULL,
    at           TEXT NOT NULL,
    seq          INTEGER NOT NULL,       -- mirror_cursor stamp
    PRIMARY KEY (note_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX note_access_user ON note_access (user_id, seq);
-- Every note delete looks up the rows found from it, for ON DELETE SET NULL.
CREATE INDEX note_access_from ON note_access (from_note_id) WHERE from_note_id IS NOT NULL;

-- Access a user lost, so the delta can tell them. Only a delete revokes.
CREATE TABLE revoked (
    note_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    seq     INTEGER NOT NULL,
    PRIMARY KEY (note_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX revoked_user ON revoked (user_id, seq);

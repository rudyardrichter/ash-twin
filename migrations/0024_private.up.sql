-- 1 when only the owner and the people the owner chose can read the note.
ALTER TABLE notes ADD COLUMN private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1));

DROP INDEX notes_title_unique;
CREATE UNIQUE INDEX notes_public_title ON notes (title COLLATE NOCASE)
    WHERE titled = 1 AND private = 0;
CREATE UNIQUE INDEX notes_private_title ON notes (owner, title COLLATE NOCASE)
    WHERE titled = 1 AND private = 1;

-- dst_owner is the owner of dst_id, and NULL exactly when dst_id is.
ALTER TABLE links ADD COLUMN src_owner TEXT NOT NULL DEFAULT '';
ALTER TABLE links ADD COLUMN dst_owner TEXT;
UPDATE links SET src_owner = (SELECT owner FROM notes WHERE id = links.src_id),
                 dst_owner = (SELECT owner FROM notes WHERE id = links.dst_id);
CREATE INDEX links_out ON links (src_owner, dst_id) WHERE src_owner <> dst_owner;
CREATE INDEX links_in ON links (dst_owner, dst_id) WHERE src_owner <> dst_owner;

-- The renamed note's flag at the rename.
ALTER TABLE renames ADD COLUMN private INTEGER NOT NULL DEFAULT 0;

-- The note this note's meta.taken names.
ALTER TABLE notes ADD COLUMN taken_by TEXT;
CREATE INDEX notes_taken_by ON notes (taken_by) WHERE taken_by IS NOT NULL;

-- head is the note's last log seq when the row paused, 0 for a note with no log.
CREATE TABLE paused_access (
    note_id      TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL,
    via          TEXT NOT NULL,
    from_note_id TEXT REFERENCES notes (id) ON DELETE SET NULL,
    at           TEXT NOT NULL,
    first_seq    INTEGER NOT NULL,
    shared       INTEGER NOT NULL,
    head         INTEGER NOT NULL,
    PRIMARY KEY (note_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX paused_access_from ON paused_access (from_note_id) WHERE from_note_id IS NOT NULL;

-- shared is 1 when the owner chose this person; a row the choice alone made has via 'share'.
-- first_seq keeps its default so that an older release's insert still passes NOT NULL until the
-- trigger fills it.
CREATE TABLE note_access_next (
    note_id      TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL,
    via          TEXT NOT NULL CHECK (via IN ('link', 'follow', 'palette', 'answer', 'share')),
    from_note_id TEXT REFERENCES notes (id) ON DELETE SET NULL,
    at           TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    first_seq    INTEGER NOT NULL DEFAULT 9223372036854775807,
    shared       INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1)),
    PRIMARY KEY (note_id, user_id)
) STRICT, WITHOUT ROWID;
INSERT INTO note_access_next (note_id, user_id, via, from_note_id, at, seq, first_seq)
SELECT note_id, user_id, via, from_note_id, at, seq, first_seq FROM note_access;
DROP TABLE note_access;
ALTER TABLE note_access_next RENAME TO note_access;
CREATE INDEX note_access_user ON note_access (user_id, seq);
CREATE INDEX note_access_from ON note_access (from_note_id) WHERE from_note_id IS NOT NULL;

-- Create the trigger after the copy, or it resets every copied floor.
CREATE TRIGGER note_access_first_seq AFTER INSERT ON note_access BEGIN
    UPDATE note_access
    SET first_seq = coalesce((SELECT MAX(seq) FROM updates WHERE note_id = new.note_id), 0)
    WHERE note_id = new.note_id AND user_id = new.user_id;
END;

-- Fails while a note is private, so an older release never resolves a link to one by its title.
CREATE TABLE no_private_notes (private INTEGER NOT NULL CHECK (private = 0)) STRICT;
INSERT INTO no_private_notes SELECT private FROM notes WHERE private = 1 LIMIT 1;
DROP TABLE no_private_notes;

-- Fails while a row has via 'share'.
CREATE TABLE note_access_prev (
    note_id      TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL,
    via          TEXT NOT NULL CHECK (via IN ('link', 'follow', 'palette', 'answer')),
    from_note_id TEXT REFERENCES notes (id) ON DELETE SET NULL,
    at           TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    first_seq    INTEGER NOT NULL DEFAULT 9223372036854775807,
    PRIMARY KEY (note_id, user_id)
) STRICT, WITHOUT ROWID;
INSERT INTO note_access_prev (note_id, user_id, via, from_note_id, at, seq, first_seq)
SELECT note_id, user_id, via, from_note_id, at, seq, first_seq FROM note_access;
DROP TABLE note_access;
ALTER TABLE note_access_prev RENAME TO note_access;
CREATE INDEX note_access_user ON note_access (user_id, seq);
CREATE INDEX note_access_from ON note_access (from_note_id) WHERE from_note_id IS NOT NULL;
CREATE TRIGGER note_access_first_seq AFTER INSERT ON note_access BEGIN
    UPDATE note_access
    SET first_seq = coalesce((SELECT MAX(seq) FROM updates WHERE note_id = new.note_id), 0)
    WHERE note_id = new.note_id AND user_id = new.user_id;
END;

DROP TABLE paused_access;

DROP INDEX notes_taken_by;
ALTER TABLE notes DROP COLUMN taken_by;

ALTER TABLE renames DROP COLUMN private;

DROP INDEX links_in;
DROP INDEX links_out;
ALTER TABLE links DROP COLUMN dst_owner;
ALTER TABLE links DROP COLUMN src_owner;

DROP INDEX notes_private_title;
DROP INDEX notes_public_title;
CREATE UNIQUE INDEX notes_title_unique ON notes (title COLLATE NOCASE) WHERE titled = 1;
ALTER TABLE notes DROP COLUMN private;

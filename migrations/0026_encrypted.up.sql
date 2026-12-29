ALTER TABLE notes ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0, 1));
-- The newest snapshot's head, and that snapshot's seq.
ALTER TABLE notes ADD COLUMN head BLOB;
ALTER TABLE notes ADD COLUMN head_seq INTEGER;
-- The proof that a device of the owner ended the encryption, with its nonce and its through.
-- NULL while the note is encrypted, and for a note that never was.
ALTER TABLE notes ADD COLUMN ended BLOB;
ALTER TABLE notes ADD COLUMN ended_nonce TEXT;
ALTER TABLE notes ADD COLUMN ended_through INTEGER;

-- seq continues the numbering of updates, so a note has one last seq across both tables.
CREATE TABLE encrypted_log (
    note_id TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    seq     INTEGER NOT NULL,
    -- A snapshot's state includes every entry through this seq, and the server deletes those
    -- entries. NULL for an update.
    through INTEGER,
    -- 8 random bytes from the server, so a device can tell that the entry at its cursor is
    -- still the one it applied.
    tag     BLOB NOT NULL,
    blob    BLOB NOT NULL,
    ts      TEXT NOT NULL,
    PRIMARY KEY (note_id, seq)
) STRICT, WITHOUT ROWID;

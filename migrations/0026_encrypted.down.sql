-- Fails while a note is encrypted: an older release would seed a plaintext log for it.
CREATE TABLE no_encrypted_notes (encrypted INTEGER NOT NULL CHECK (encrypted = 0)) STRICT;
INSERT INTO no_encrypted_notes SELECT encrypted FROM notes WHERE encrypted = 1 LIMIT 1;
DROP TABLE no_encrypted_notes;

DROP TABLE encrypted_log;

ALTER TABLE notes DROP COLUMN ended_through;
ALTER TABLE notes DROP COLUMN ended_nonce;
ALTER TABLE notes DROP COLUMN ended;
ALTER TABLE notes DROP COLUMN head_seq;
ALTER TABLE notes DROP COLUMN head;
ALTER TABLE notes DROP COLUMN encrypted;

ALTER TABLE notes ADD COLUMN capture_key TEXT;

CREATE UNIQUE INDEX notes_capture_key_unique ON notes (capture_key)
    WHERE capture_key IS NOT NULL;

-- Idempotent mobile capture: autosave fires create repeatedly
-- (debounce windows, retries after timeouts), so the client supplies a
-- per-capture key and every create under one key converges on one note.
-- The key stays on the note afterwards — harmless, and it makes any late
-- retry converge too.
ALTER TABLE notes ADD COLUMN capture_key TEXT;

-- One note per capture key. Partial: NULL means "not created via keyed
-- capture" and never collides.
CREATE UNIQUE INDEX notes_capture_key_unique ON notes (capture_key)
    WHERE capture_key IS NOT NULL;

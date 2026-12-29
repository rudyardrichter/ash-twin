-- Rename obligations. One row per title change that something still links to,
-- written in the transaction that changes the title, so the obligation is
-- durable exactly if the rename is. done_ts NULL is work the rewrite worker
-- (core/src/renames.rs) has not finished; a row pending past a minute alarms
-- on /healthz. Stamped rows stay as the corpus title history.
--
-- ON DELETE CASCADE: deleting the renamed note voids its obligations. Its
-- referrers' [[Old Title]] spans go unresolved, which is right for a target
-- that no longer exists, and a row no guard could ever complete would alarm
-- forever.
CREATE TABLE renames (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    old_title TEXT NOT NULL,
    new_title TEXT NOT NULL,
    created_ts TEXT NOT NULL,
    done_ts TEXT
) STRICT;

-- Both readers of this table want pending rows alone, and history grows
-- without bound.
CREATE INDEX renames_pending ON renames (id) WHERE done_ts IS NULL;

-- The cascade scans by note_id, and deleting a note must not walk the whole
-- history to find its rows.
CREATE INDEX renames_note ON renames (note_id);

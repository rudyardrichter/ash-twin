-- The CRDT doc engine's persistence. The append-only update log is the
-- single authority for a note's content and metadata; from here on,
-- notes.{title,body,tags} are a derived mirror for any note that has log
-- rows.

-- Append-only, retained indefinitely: the history is the feature, and
-- snapshots exist purely for load speed. seq is dense from 0 per note and
-- assigned inside a single INSERT statement, which is only race-free with
-- exactly one writing connection (core/src/db.rs).
CREATE TABLE updates (
    note_id     TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    update_blob BLOB NOT NULL,  -- yrs update, v1 encoding
    ts          TEXT NOT NULL,  -- RFC 3339 UTC
    PRIMARY KEY (note_id, seq)
) STRICT;

-- Load-speed accelerator: cold load = state_blob + replay of updates with
-- seq > last_seq. Regenerated past a threshold of tail updates and on idle
-- eviction; deleting a row costs a full-log replay, never data.
CREATE TABLE snapshots (
    note_id    TEXT PRIMARY KEY REFERENCES notes (id) ON DELETE CASCADE,
    state_blob BLOB NOT NULL,  -- whole doc state as one yrs v1 update
    last_seq   INTEGER NOT NULL,
    ts         TEXT NOT NULL
) STRICT;

-- Updates that failed to decode or apply, or arrived for a purged/absent
-- doc: kept for inspection and alarmed via /healthz, never dropped. No
-- foreign key, because holding a blob for an id that no longer (or never
-- did) exist is this table's job.
CREATE TABLE quarantined_updates (
    id          INTEGER PRIMARY KEY,
    note_id     TEXT NOT NULL,
    update_blob BLOB NOT NULL,
    error       TEXT NOT NULL,
    ts          TEXT NOT NULL
) STRICT;

-- How far the derived mirror (title/body/tags + FTS) has consumed the log.
-- NULL = the note has no doc yet and the columns are still the pre-CRDT
-- placeholder store. Startup reconciliation re-derives any note whose log
-- is ahead of this.
ALTER TABLE notes ADD COLUMN indexed_seq INTEGER;

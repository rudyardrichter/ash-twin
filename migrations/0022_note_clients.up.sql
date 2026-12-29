-- The commit that first logs an insert under an id maps it, and nothing remaps it
-- (core/src/hands.rs).
CREATE TABLE note_clients (
    note_id   TEXT    NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    client_id INTEGER NOT NULL,   -- below 2^53
    user_id   TEXT    NOT NULL,   -- apert user id, separate database
    at        TEXT    NOT NULL,   -- TIMESTAMP_NOW of the commit that mapped it
    PRIMARY KEY (note_id, client_id)
) STRICT, WITHOUT ROWID;

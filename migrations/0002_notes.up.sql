-- Notes (roadmap Phase 2). `body` is a plain markdown mirror for now; the
-- CRDT update log arrives in Phase 3 and makes this column a
-- derived mirror kept in sync for FTS and export, not the source of truth.
CREATE TABLE notes (
    id         TEXT PRIMARY KEY,  -- ULID, lowercase
    owner      TEXT NOT NULL,     -- auth_users.id, in the separate auth
                                  -- database, so no foreign key
    title      TEXT NOT NULL,
    body       TEXT NOT NULL DEFAULT '',
    tags       TEXT NOT NULL DEFAULT '[]',  -- JSON array of strings; the
                                            -- only organization (untagged
                                            -- = inbox, derived not stored)
    created_at TEXT NOT NULL,               -- RFC 3339 UTC
    updated_at TEXT NOT NULL
) STRICT;

-- Titles are link targets ([[Title]] resolves case-insensitively), so two
-- notes distinguished only by case would make links ambiguous.
CREATE UNIQUE INDEX notes_title_unique ON notes (title COLLATE NOCASE);

-- External-content FTS5 mirror: the index reads row text back from `notes`
-- (no duplicate storage), which makes the triggers below load-bearing —
-- a mutation that bypasses them leaves the index silently stale. All
-- mutations go through the one writer pool (core/src/db.rs), so the
-- triggers see every write.
CREATE VIRTUAL TABLE notes_fts USING fts5(
    title,
    body,
    content = 'notes',
    content_rowid = 'rowid'
);

CREATE TRIGGER notes_fts_insert AFTER INSERT ON notes BEGIN
    INSERT INTO notes_fts (rowid, title, body)
    VALUES (new.rowid, new.title, new.body);
END;

CREATE TRIGGER notes_fts_delete AFTER DELETE ON notes BEGIN
    INSERT INTO notes_fts (notes_fts, rowid, title, body)
    VALUES ('delete', old.rowid, old.title, old.body);
END;

CREATE TRIGGER notes_fts_update AFTER UPDATE ON notes BEGIN
    INSERT INTO notes_fts (notes_fts, rowid, title, body)
    VALUES ('delete', old.rowid, old.title, old.body);
    INSERT INTO notes_fts (rowid, title, body)
    VALUES (new.rowid, new.title, new.body);
END;

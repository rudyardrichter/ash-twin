-- Derived link graph: rows are written by the indexer
-- (core/src/docs.rs write_links) from [[…]] spans in the mirror body;
-- fully rebuildable, never authored. anchor is the span's inner text.
-- dst_id NULL = unresolved (no NOCASE-exact title match).
CREATE TABLE links (
    src_id TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    anchor TEXT NOT NULL COLLATE NOCASE,
    dst_id TEXT REFERENCES notes (id) ON DELETE SET NULL,
    PRIMARY KEY (src_id, anchor)
) STRICT, WITHOUT ROWID;

CREATE INDEX links_dst ON links (dst_id);

CREATE INDEX links_anchor ON links (anchor);

-- Resolution follows the title lifecycle in pure SQL; only span parsing
-- needs Rust. anchor's NOCASE collation matches notes_title_unique's, so
-- these comparisons resolve exactly the titles [[links]] resolve to.
-- Deletion needs no trigger: CASCADE clears outgoing rows, SET NULL
-- unresolves inbound ones.
CREATE TRIGGER links_resolve_on_create AFTER INSERT ON notes BEGIN
    UPDATE links SET dst_id = new.id WHERE anchor = new.title;
END;

-- write_mirror SETs title on every commit, so guard on an actual change.
CREATE TRIGGER links_resolve_on_retitle AFTER UPDATE OF title ON notes
WHEN new.title <> old.title BEGIN
    UPDATE links SET dst_id = NULL WHERE dst_id = old.id;
    UPDATE links SET dst_id = new.id WHERE anchor = new.title;
END;

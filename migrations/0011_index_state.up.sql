-- What the derived indexes were last built from. One row per index:
-- 'links_grammar' is the [[…]] grammar version (core/src/links.rs
-- GRAMMAR) that wrote the rows now in `links`. A boot whose
-- compiled-in version differs rescans every note and stamps the new one.
-- No row means the same as a stale one, since nothing has stamped it yet.
CREATE TABLE index_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) STRICT;

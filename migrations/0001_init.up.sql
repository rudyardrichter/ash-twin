-- Placeholder first migration: proves the migration pipeline end to end.
-- Real schema (notes, updates, snapshots, links, ...) arrives with the
-- features that need it, each as its own migration.
CREATE TABLE schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) STRICT;

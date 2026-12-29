ALTER TABLE notes ADD COLUMN mirror_seq INTEGER NOT NULL DEFAULT 0;

-- This UPDATE fires the unguarded notes_fts_update trigger on every row: a
-- one-time FTS rebuild inside the migration, accepted at this scale.
UPDATE notes SET mirror_seq = t.rn
FROM (SELECT id, row_number() OVER (ORDER BY updated_at ASC, id ASC) AS rn
      FROM notes) AS t
WHERE notes.id = t.id;

-- UNIQUE, and created after the backfill: a future write path that forgets to
-- stamp then fails on its second unstamped insert, instead of leaving seq-0
-- rows that no delta ever carries.
CREATE UNIQUE INDEX notes_mirror_seq ON notes (mirror_seq);

-- Permanent rows. Cleanup would let a client cursor outlive the tombstones it
-- needs, and the delete would never reach that client.
CREATE TABLE tombstones (
    id    TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    seq   INTEGER NOT NULL
) STRICT;

CREATE INDEX tombstones_seq ON tombstones (seq);

-- Persisted rather than derived from MAX(mirror_seq), which would regress
-- whenever the newest rows are deleted.
CREATE TABLE mirror_cursor (
    id  INTEGER PRIMARY KEY CHECK (id = 0),
    seq INTEGER NOT NULL
) STRICT;

INSERT INTO mirror_cursor (id, seq)
SELECT 0, coalesce(MAX(mirror_seq), 0) FROM notes;

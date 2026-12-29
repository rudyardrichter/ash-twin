-- Orders the boot list and any future keyset cursor
-- (WHERE (updated_at, id) < (?, ?)) without a table scan + sort.
CREATE INDEX notes_recency ON notes (owner, updated_at DESC, id DESC);

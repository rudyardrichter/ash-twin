-- Triggers cannot grant access; core/src/docs.rs resolve_inbound resolves inbound links and
-- grants in one transaction.
DROP TRIGGER links_resolve_on_retitle;
DROP TRIGGER links_resolve_on_create;

-- writer: the user whose edit added the row. at: when, for a row an edit added that reached
-- someone else's page; else ''.
ALTER TABLE links ADD COLUMN writer TEXT NOT NULL DEFAULT '';
ALTER TABLE links ADD COLUMN at TEXT NOT NULL DEFAULT '';
UPDATE links SET writer = (SELECT owner FROM notes WHERE notes.id = links.src_id);
CREATE INDEX links_at ON links (at) WHERE at <> '';

-- No link that predates this migration makes a grant.
INSERT INTO index_state (key, value)
VALUES ('grants_watermark', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

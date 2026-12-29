ALTER TABLE links ADD COLUMN at TEXT NOT NULL DEFAULT '';
CREATE INDEX links_at ON links (at) WHERE at <> '';
INSERT INTO index_state (key, value)
VALUES ('grants_watermark', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

DELETE FROM index_state WHERE key = 'grants_watermark';
DROP INDEX links_at;
ALTER TABLE links DROP COLUMN at;
ALTER TABLE links DROP COLUMN writer;

CREATE TRIGGER links_resolve_on_create AFTER INSERT ON notes BEGIN
    UPDATE links SET dst_id = new.id WHERE anchor = new.title;
END;

-- write_mirror SETs title on every commit, so guard on an actual change.
CREATE TRIGGER links_resolve_on_retitle AFTER UPDATE OF title ON notes
WHEN new.title <> old.title BEGIN
    UPDATE links SET dst_id = NULL WHERE dst_id = old.id;
    UPDATE links SET dst_id = new.id WHERE anchor = new.title;
END;

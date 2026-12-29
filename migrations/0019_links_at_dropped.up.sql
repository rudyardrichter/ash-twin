DELETE FROM index_state WHERE key = 'grants_watermark';
DROP INDEX links_at;
ALTER TABLE links DROP COLUMN at;

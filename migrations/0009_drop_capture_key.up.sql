-- Clients now mint the id themselves (WS /sync/{id}?create=1), and a
-- client-minted id IS the idempotency key — a replayed create for the same
-- id is the same doc.
DROP INDEX notes_capture_key_unique;
ALTER TABLE notes DROP COLUMN capture_key;

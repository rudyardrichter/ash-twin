-- Fails while a person has a key list: an older release would have no key to check an
-- encrypted value against.
CREATE TABLE no_key_lists (version INTEGER NOT NULL CHECK (version = 0)) STRICT;
INSERT INTO no_key_lists SELECT version FROM key_versions LIMIT 1;
DROP TABLE no_key_lists;

DROP TABLE key_removed_passkeys;
DROP TABLE key_devices;
DROP TABLE key_sessions;
DROP TABLE key_anchors;
DROP TABLE key_links;
DROP TABLE key_wraps;
DROP TABLE key_records;
DROP TABLE key_versions;
DROP TABLE key_people;

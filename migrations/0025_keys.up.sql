-- The rows here are the key store's log applied up to key_people.log, except key_sessions and
-- the seen and signed_out of key_devices. A restore of this database loses none of the rest:
-- the server applies the objects after that number again.

-- key_id is the key id of the person's newest record, and NULL for a person with no list.
CREATE TABLE key_people (
    user_id TEXT NOT NULL PRIMARY KEY,
    log     INTEGER NOT NULL,
    key_id  TEXT
) STRICT, WITHOUT ROWID;

CREATE TABLE key_versions (
    user_id  TEXT NOT NULL,
    version  INTEGER NOT NULL,
    bytes    BLOB NOT NULL,
    sha256   BLOB NOT NULL,
    sig      BLOB NOT NULL,
    approval TEXT,
    proof    TEXT,
    PRIMARY KEY (user_id, version)
) STRICT, WITHOUT ROWID;

CREATE TABLE key_records (
    user_id TEXT NOT NULL,
    n       INTEGER NOT NULL,
    bytes   BLOB NOT NULL,
    sha256  BLOB NOT NULL,
    sig     BLOB NOT NULL,
    PRIMARY KEY (user_id, n)
) STRICT, WITHOUT ROWID;

-- in_record is 1 for a wrap of the key's own record, which does not count toward the four that
-- one device can add for one place.
CREATE TABLE key_wraps (
    user_id   TEXT NOT NULL,
    key_id    TEXT NOT NULL,
    recipient TEXT NOT NULL,
    bytes     BLOB NOT NULL,
    sender    TEXT NOT NULL,
    in_record INTEGER NOT NULL CHECK (in_record IN (0, 1)),
    PRIMARY KEY (user_id, key_id, recipient, bytes)
) STRICT, WITHOUT ROWID;

CREATE TABLE key_links (
    user_id   TEXT NOT NULL,
    newer     TEXT NOT NULL,
    older     TEXT NOT NULL,
    bytes     BLOB NOT NULL,
    sender    TEXT NOT NULL,
    in_record INTEGER NOT NULL CHECK (in_record IN (0, 1)),
    PRIMARY KEY (user_id, newer, older, bytes)
) STRICT, WITHOUT ROWID;

-- output is NULL for the code's anchor.
CREATE TABLE key_anchors (
    user_id   TEXT NOT NULL,
    recipient TEXT NOT NULL,
    sha256    BLOB NOT NULL,
    output    TEXT,
    PRIMARY KEY (user_id, recipient)
) STRICT, WITHOUT ROWID;

-- A row stays until apert has ended the session, also after a version removed the device.
CREATE TABLE key_sessions (
    user_id   TEXT NOT NULL,
    session   TEXT NOT NULL,
    recipient TEXT NOT NULL,
    PRIMARY KEY (user_id, session)
) STRICT, WITHOUT ROWID;

-- One row for each device of the newest version. since is when its version was applied here,
-- and seen is NULL until a bound session of the device makes a request. Both are in seconds.
CREATE TABLE key_devices (
    user_id    TEXT NOT NULL,
    recipient  TEXT NOT NULL,
    since      INTEGER NOT NULL,
    seen       INTEGER,
    signed_out INTEGER NOT NULL DEFAULT 0 CHECK (signed_out IN (0, 1)),
    PRIMARY KEY (user_id, recipient)
) STRICT, WITHOUT ROWID;

-- Each passkey that a version removed from `passkeys` and no later version has again.
CREATE TABLE key_removed_passkeys (
    user_id    TEXT NOT NULL,
    credential TEXT NOT NULL,
    PRIMARY KEY (user_id, credential)
) STRICT, WITHOUT ROWID;

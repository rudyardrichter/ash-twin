-- One row per user who finished onboarding, keyed by auth_users.id in the
-- separate auth database, so no foreign key can hold it.
CREATE TABLE user_prefs (
    user_id TEXT PRIMARY KEY,
    hue INTEGER NOT NULL,
    toured_at TEXT
) STRICT;

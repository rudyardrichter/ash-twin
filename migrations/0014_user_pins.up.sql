-- Apart from user_prefs, whose row needs a hue: a user who never onboarded,
-- and the no-auth owner, still pin queries. `pins` is a JSON array of query
-- strings in nav order.
CREATE TABLE user_pins (
    user_id TEXT PRIMARY KEY,
    pins TEXT NOT NULL
) STRICT;

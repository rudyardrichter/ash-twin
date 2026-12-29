-- user_id is auth_users.id in the separate auth database, or 'local' on a
-- server without accounts. handle is the username at the time of the report.
-- details is a JSON object that only the web client defines.
CREATE TABLE bug_reports (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    user_id TEXT NOT NULL,
    handle TEXT,
    server_commit TEXT NOT NULL,
    message TEXT NOT NULL,
    details TEXT NOT NULL
) STRICT;

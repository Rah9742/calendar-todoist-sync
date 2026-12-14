CREATE TABLE todoist_auth_failures (
  fingerprint TEXT PRIMARY KEY, reason TEXT NOT NULL, failed_at INTEGER NOT NULL,
  state_hash TEXT, state_expires INTEGER
);

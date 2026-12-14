CREATE TABLE resolved_job_failures (
  message_id TEXT PRIMARY KEY, mapping TEXT NOT NULL, kind TEXT NOT NULL,
  code TEXT NOT NULL, attempts INTEGER NOT NULL, first_failed INTEGER NOT NULL,
  last_failed INTEGER NOT NULL, retry_at INTEGER NOT NULL,
  resolved_at INTEGER NOT NULL, resolution TEXT NOT NULL, recovery_completed INTEGER NOT NULL
);

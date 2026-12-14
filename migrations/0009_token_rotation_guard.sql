-- Only a one-way digest is stored. The credential remains in Secrets Store.
CREATE TABLE token_rotation_guard (
  fingerprint TEXT PRIMARY KEY,
  attempted_at INTEGER NOT NULL
);

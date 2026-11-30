-- One row per accepted daily report. No IP address is stored: the Worker keeps only the
-- two-letter country Cloudflare derives from the connection.
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at INTEGER NOT NULL,
  install_id TEXT NOT NULL,
  version TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  country TEXT,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_install ON reports(install_id, received_at DESC);
CREATE INDEX IF NOT EXISTS reports_received ON reports(received_at DESC);

-- Flattened run groups for queries by agent and model.
CREATE TABLE IF NOT EXISTS runs (
  report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  received_at INTEGER NOT NULL,
  harness TEXT NOT NULL,
  model TEXT,
  runs INTEGER NOT NULL,
  pass INTEGER NOT NULL,
  fail INTEGER NOT NULL,
  minutes REAL NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cost REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_received ON runs(received_at DESC);

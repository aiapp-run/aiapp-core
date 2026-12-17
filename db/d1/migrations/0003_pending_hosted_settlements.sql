CREATE TABLE IF NOT EXISTS pending_hosted_settlements (
  event_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  reservation_id TEXT,
  requests INTEGER NOT NULL,
  compute_ms INTEGER NOT NULL,
  egress_bytes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_hosted_settlements_updated
  ON pending_hosted_settlements(status, updated_at, attempts);

export const STATE_STORE_SCHEMA_VERSION = 1;

export const STATE_STORE_META_DDL = `
CREATE TABLE IF NOT EXISTS meta(
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  schema_version INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);`;

export const STATE_STORE_SCHEMA_DDL = `
${STATE_STORE_META_DDL}
CREATE TABLE IF NOT EXISTS idempotency_receipts(
  idempotency_key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expires
  ON idempotency_receipts(expires_at_ms);

CREATE TABLE IF NOT EXISTS pending_gates(
  gate_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_gates_expires
  ON pending_gates(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_pending_gates_kind
  ON pending_gates(kind, expires_at_ms);

CREATE TABLE IF NOT EXISTS active_slots(
  pool_key TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  metadata_json TEXT,
  PRIMARY KEY(pool_key, owner_id)
);
CREATE INDEX IF NOT EXISTS idx_active_slots_expires
  ON active_slots(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_active_slots_pool_expires
  ON active_slots(pool_key, expires_at_ms);

CREATE TABLE IF NOT EXISTS provider_runtime_state(
  provider_key TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence_outbox(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'claimed', 'done')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_expires_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_evidence_outbox_ready
  ON evidence_outbox(status, next_attempt_at_ms, seq);
CREATE INDEX IF NOT EXISTS idx_evidence_outbox_lease
  ON evidence_outbox(status, lease_expires_at_ms, seq);

CREATE TABLE IF NOT EXISTS selection_rollup(
  bucket_key TEXT PRIMARY KEY,
  total_count INTEGER NOT NULL,
  success_count INTEGER NOT NULL,
  failure_count INTEGER NOT NULL,
  latency_sum_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS backlog_events(
  stream TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  delta INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY(stream, seq),
  UNIQUE(stream, event_key)
);
CREATE INDEX IF NOT EXISTS idx_backlog_events_kind_seq
  ON backlog_events(stream, kind, seq);

CREATE TABLE IF NOT EXISTS rollup_cursors(
  stream_name TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);`;

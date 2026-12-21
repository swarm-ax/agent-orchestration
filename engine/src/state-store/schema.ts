export const STATE_STORE_SCHEMA_VERSION = 4;

export const STATE_STORE_META_DDL = `
CREATE TABLE IF NOT EXISTS meta(
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  schema_version INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);`;

export const STATE_STORE_V2_DDL = `
CREATE TABLE IF NOT EXISTS review_adjudications(repo TEXT NOT NULL,
  ref_key TEXT NOT NULL,
  round_run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  original_class TEXT NOT NULL,
  adjudicated_class TEXT NOT NULL CHECK(adjudicated_class IN ('follow-up', 'accepted-risk', 'blocking')),
  reason_code TEXT NOT NULL,
  evidence_ref TEXT,
  evidence_sha TEXT,
  note TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK(actor_role IN ('orchestrator', 'owner', 'tie-breaker')),
  actor_run_id TEXT NOT NULL,
  actor_model TEXT,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  conflict_flag INTEGER NOT NULL DEFAULT 0,
  audit_status TEXT NOT NULL DEFAULT 'none' CHECK(audit_status IN ('none', 'queued', 'upheld', 'overturned')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(repo, ref_key, round_run_id, finding_id)
);
CREATE INDEX IF NOT EXISTS idx_review_adj_ref
  ON review_adjudications(repo, ref_key, updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_review_adj_audit
  ON review_adjudications(audit_status, updated_at_ms);

CREATE TABLE IF NOT EXISTS reviewer_calibration_rollup(
  model_id TEXT NOT NULL,
  stratum_key TEXT NOT NULL,
  snapshot_epoch TEXT NOT NULL,
  eff_pr_weight REAL NOT NULL DEFAULT 0.0,
  overseverity_num REAL NOT NULL DEFAULT 0.0,
  confirmed_hard_num REAL NOT NULL DEFAULT 0.0,
  other_block_num REAL NOT NULL DEFAULT 0.0,
  e_process_value REAL NOT NULL DEFAULT 1.0,
  last_event_ms INTEGER NOT NULL,
  PRIMARY KEY(model_id, stratum_key)
);

CREATE TABLE IF NOT EXISTS orchestrator_adjudication_rollup(
  actor_model TEXT NOT NULL,
  finding_tier TEXT NOT NULL CHECK(finding_tier IN ('hard', 'soft')),
  total_opportunities REAL NOT NULL DEFAULT 0.0,
  downgraded_count REAL NOT NULL DEFAULT 0.0,
  audited_count INTEGER NOT NULL DEFAULT 0,
  confirmed_misses INTEGER NOT NULL DEFAULT 0,
  e_process_abuse REAL NOT NULL DEFAULT 1.0,
  last_event_ms INTEGER NOT NULL,
  PRIMARY KEY(actor_model, finding_tier)
);`;

export const STATE_STORE_V3_DDL = `
CREATE TABLE IF NOT EXISTS etag_cache(
  cache_key TEXT PRIMARY KEY NOT NULL,
  etag TEXT NOT NULL,
  body TEXT NOT NULL,
  fetched_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_etag_cache_expires ON etag_cache(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_etag_cache_eviction ON etag_cache(updated_at_ms, cache_key);

CREATE TABLE IF NOT EXISTS effort_ceilings(
  scope_key TEXT PRIMARY KEY NOT NULL,
  max_effort TEXT NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL,
  recorded_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_effort_ceilings_expires ON effort_ceilings(expires_at_ms);`;

export const STATE_STORE_V4_DDL = `
CREATE TABLE IF NOT EXISTS pr_lineage(
  repo TEXT NOT NULL,
  pr_ref TEXT NOT NULL,
  lineage_id TEXT NOT NULL,
  depth INTEGER NOT NULL CHECK(depth >= 0),
  epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch >= 0),
  closed_head_sha TEXT NOT NULL,
  prod_files_json TEXT NOT NULL,
  prod_loc INTEGER NOT NULL CHECK(prod_loc >= 0),
  linked_issues_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(repo, pr_ref)
);
CREATE INDEX IF NOT EXISTS idx_pr_lineage_chain
  ON pr_lineage(repo, lineage_id, depth);
CREATE INDEX IF NOT EXISTS idx_pr_lineage_updated
  ON pr_lineage(repo, updated_at_ms);

CREATE TABLE IF NOT EXISTS certified_blobs(
  repo TEXT NOT NULL,
  pr_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  blob_sha TEXT NOT NULL,
  deps_fingerprint TEXT NOT NULL,
  verified_head_sha TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY(repo, pr_ref, path)
);
CREATE INDEX IF NOT EXISTS idx_certified_blobs_lookup
  ON certified_blobs(repo, path, blob_sha);`;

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
);
${STATE_STORE_V2_DDL}
${STATE_STORE_V3_DDL}
${STATE_STORE_V4_DDL}`;

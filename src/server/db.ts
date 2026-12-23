// SQLite store (node:sqlite, no native build). One row per sample investigation = also the job record.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export type Db = DatabaseSync;

export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS investigations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sample_key TEXT NOT NULL,
  pipeline_version TEXT NOT NULL,
  anomaly_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, evidence_index INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',          -- QUEUED | RUNNING | COMPLETED | OUT_OF_SCOPE | FAILED
  attempts INTEGER NOT NULL DEFAULT 0,             -- attempts in the current run (retry budget)
  runs INTEGER NOT NULL DEFAULT 0,                 -- total executions; agent_results.attempt stores this sequence
  next_run_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_error TEXT,
  retailer TEXT, country TEXT, attribute TEXT, issue_type TEXT,
  product_no TEXT, product_name TEXT, product_url TEXT,
  detected_at TEXT,                                -- first anomalous crawl for this product (screenshot B)
  current_value TEXT,
  classification TEXT, root_cause TEXT, confidence TEXT, rule_id TEXT,
  hub_review_status TEXT,                          -- engineer review at anomaly level (Hub)
  hub_sample_label TEXT,                           -- per-sample label in Hub, if any
  vision_provider TEXT,
  outcome_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (sample_key, pipeline_version)
);
CREATE INDEX IF NOT EXISTS ix_inv_status ON investigations(status, next_run_at);
CREATE TABLE IF NOT EXISTS agent_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  agent TEXT NOT NULL, status TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT NOT NULL,
  input_json TEXT, output_json TEXT, notes_json TEXT, errors_json TEXT
);
CREATE INDEX IF NOT EXISTS ix_ar_inv ON agent_results(investigation_id, attempt);
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  investigation_id INTEGER NOT NULL REFERENCES investigations(id),
  anomaly_id TEXT NOT NULL, sample_key TEXT NOT NULL,
  retailer TEXT, attribute TEXT,
  ai_classification TEXT, ai_root_cause TEXT, ai_confidence TEXT, ai_rule_id TEXT, pipeline_version TEXT,
  engineer_classification TEXT NOT NULL, engineer_root_cause TEXT,
  agrees INTEGER NOT NULL,
  reason TEXT,
  screenshot_refs_json TEXT, historical_evidence_json TEXT,
  engineer TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS ix_fb_inv ON feedback(investigation_id, created_at);
CREATE TABLE IF NOT EXISTS uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL, uploaded_by TEXT NOT NULL,
  anomalies INTEGER NOT NULL, samples INTEGER NOT NULL,
  skipped_json TEXT, warnings_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS upload_items (
  upload_id INTEGER NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  PRIMARY KEY (upload_id, investigation_id)
);
CREATE TABLE IF NOT EXISTS rule_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id INTEGER REFERENCES feedback(id),
  retailer TEXT, attribute TEXT,
  target TEXT NOT NULL,                            -- DETERMINISTIC_RULE | RETAILER_CONFIG | VISION_PROMPT | THRESHOLD
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PROPOSED',         -- PROPOSED | APPROVED | REJECTED  (approval never changes rules automatically)
  proposed_by TEXT NOT NULL, reviewed_by TEXT, review_note TEXT, reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Anomaly Hub actions (review-signal per sample). One row per sample+verdict = idempotency key.
CREATE TABLE IF NOT EXISTS hub_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  sample_key TEXT NOT NULL,
  anomaly_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, evidence_index INTEGER NOT NULL,
  verdict TEXT NOT NULL,                     -- true_anomaly | false_positive
  reason TEXT NOT NULL,
  mode TEXT NOT NULL,                        -- SHADOW | APPROVAL | AUTO (mode when the action was prepared)
  status TEXT NOT NULL,                      -- RECOMMENDED | PENDING_APPROVAL | QUEUED | SUBMITTING | CONFIRMED | FAILED | SKIPPED | REJECTED
  confidence_score INTEGER, eligibility TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT,
  approved_by TEXT, approved_at TEXT,
  hub_response_json TEXT, last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (sample_key, verdict)
);
CREATE TABLE IF NOT EXISTS hub_action_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action_id INTEGER NOT NULL REFERENCES hub_actions(id) ON DELETE CASCADE,
  event TEXT NOT NULL, actor TEXT NOT NULL, detail_json TEXT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);
  // Additive migrations for databases created by earlier versions.
  const cols = new Set((db.prepare('PRAGMA table_info(investigations)').all() as { name: string }[]).map((c) => c.name));
  for (const [c, t] of [['confidence_score', 'INTEGER'], ['eligibility', 'TEXT'], ['stage', 'INTEGER'], ['ai_reason', 'TEXT'], ['ai_reason_status', 'TEXT'], ['explanation', 'TEXT'], ['screenshot_evidence', 'TEXT'], ['screenshot_status', 'TEXT'], ['dom_status', 'TEXT'], ['dom_value', 'TEXT'], ['dom_path', 'TEXT']] as const) if (!cols.has(c)) db.exec(`ALTER TABLE investigations ADD COLUMN ${c} ${t}`);
  const fcols = new Set((db.prepare('PRAGMA table_info(feedback)').all() as { name: string }[]).map((c) => c.name));
  for (const [c, t] of [['ai_confidence_score', 'INTEGER'], ['hub_action_status', 'TEXT'], ['evidence_path', 'TEXT']] as const) if (!fcols.has(c)) db.exec(`ALTER TABLE feedback ADD COLUMN ${c} ${t}`);
  // Serial number of a sample within its upload (1..N in file order). Every upload, including the first after a clear, starts at 1.
  const ucols = new Set((db.prepare('PRAGMA table_info(upload_items)').all() as { name: string }[]).map((c) => c.name));
  if (!ucols.has('serial_no')) db.exec('ALTER TABLE upload_items ADD COLUMN serial_no INTEGER');
  return db;
}

export const now = () => new Date().toISOString();
export const j = (v: unknown) => (v === undefined ? null : JSON.stringify(v));

// Clears investigation results so a new file can be validated from scratch.
// Kept on purpose:
//  - samples with engineer feedback (unless keepFeedback=false): the labels are the evaluation ground truth;
//  - samples with a Hub action that may have reached Anomaly Hub (queued, submitting, confirmed, failed): audit trail.
// GCS / Databricks caches are not touched (they only speed up re-runs).
import type { Db } from './db.js';

const HUB_TOUCHED = ['QUEUED', 'SUBMITTING', 'CONFIRMED', 'FAILED'];

export interface ClearOptions { uploadId?: number; keepFeedback?: boolean }
export interface ClearResult { investigations: number; uploads: number; feedback: number; kept_with_feedback: number; kept_hub_audit: number }

export class ClearBlockedError extends Error {}

const ids = (db: Db, sql: string, ...args: (string | number)[]) => new Set((db.prepare(sql).all(...args) as { id: number }[]).map((r) => r.id));
const inList = (s: Iterable<number>) => [...s].map(Number).join(',') || 'NULL';

export function clearData(db: Db, o: ClearOptions = {}): ClearResult {
  const keepFeedback = o.keepFeedback !== false;
  if (o.uploadId !== undefined && !db.prepare('SELECT 1 FROM uploads WHERE id = ?').get(o.uploadId)) throw new ClearBlockedError(`upload #${o.uploadId} not found`);

  // Candidates: everything, or the samples of one upload that no other upload also uses.
  const scope = o.uploadId === undefined
    ? ids(db, 'SELECT id FROM investigations')
    : ids(db, `SELECT investigation_id AS id FROM upload_items WHERE upload_id = ?
        AND investigation_id NOT IN (SELECT investigation_id FROM upload_items WHERE upload_id <> ?)`, o.uploadId, o.uploadId);
  const running = ids(db, `SELECT id FROM investigations WHERE status = 'RUNNING' AND id IN (${inList(scope)})`);
  if (running.size) throw new ClearBlockedError(`${running.size} sample(s) are running right now; wait for them to finish, then clear`);

  const hubTouched = ids(db, `SELECT DISTINCT investigation_id AS id FROM hub_actions WHERE status IN (${HUB_TOUCHED.map(() => '?').join(',')}) AND investigation_id IN (${inList(scope)})`, ...HUB_TOUCHED);
  const withFeedback = ids(db, `SELECT DISTINCT investigation_id AS id FROM feedback WHERE investigation_id IN (${inList(scope)})`);
  const target = [...scope].filter((id) => !hubTouched.has(id) && !(keepFeedback && withFeedback.has(id)));

  db.exec('BEGIN');
  try {
    let feedback = 0;
    if (!keepFeedback && target.length) {
      db.prepare(`DELETE FROM rule_proposals WHERE feedback_id IN (SELECT id FROM feedback WHERE investigation_id IN (${inList(target)}))`).run();
      feedback = Number(db.prepare(`DELETE FROM feedback WHERE investigation_id IN (${inList(target)})`).run().changes);
    }
    // agent_results, upload_items, hub_actions and hub_action_events cascade.
    const investigations = target.length ? Number(db.prepare(`DELETE FROM investigations WHERE id IN (${inList(target)})`).run().changes) : 0;
    const uploads = Number((o.uploadId !== undefined
      ? db.prepare('DELETE FROM uploads WHERE id = ?').run(o.uploadId)
      : db.prepare('DELETE FROM uploads WHERE id NOT IN (SELECT DISTINCT upload_id FROM upload_items)').run()).changes);
    // Clearing everything restarts the numbering: AUTOINCREMENT keeps its counter in sqlite_sequence even when every row
    // is deleted, so ids (and the next upload's sample ids) would continue from the old maximum. Reset each counter to the
    // highest id still in use (0 when the table is empty). Kept samples (feedback, Hub audit) keep their ids.
    if (o.uploadId === undefined) resetSequences(db);
    db.exec('COMMIT');
    return { investigations, uploads, feedback, kept_with_feedback: keepFeedback ? [...withFeedback].filter((id) => !hubTouched.has(id)).length : 0, kept_hub_audit: hubTouched.size };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const SEQUENCED = ['investigations', 'agent_results', 'uploads', 'hub_actions', 'hub_action_events', 'feedback', 'rule_proposals'];
export function resetSequences(db: Db) {
  for (const t of SEQUENCED) {
    // Computed in SQL so seq stays an INTEGER (a bound JS number is stored as REAL).
    db.prepare(`UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(id), 0) FROM ${t}) WHERE name = ?`).run(t);
  }
}

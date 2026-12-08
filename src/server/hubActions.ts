// Anomaly Hub action service: turns confident decisions into review-signal writes, under an explicit automation mode.
//   SHADOW   (default) — record the recommended action; never write to the Hub.
//   APPROVAL — prepare the action; an engineer approves each one before it is submitted.
//   AUTO     — submit AUTO-eligible decisions automatically; APPROVAL-eligible ones still wait for an engineer.
// Every transition is written to hub_action_events. One row per (sample, verdict) prevents duplicate actions.
// An action is CONFIRMED only when the Hub's response echoes the same sample, verdict and reason.
import type { HubSource } from '../integrations/hub.js';
import { parseEvidence, screenshotUrlOf } from '../integrations/hub.js';
import { confirmsSignal, type HubWriter, type ReviewSignal } from '../integrations/hubWriter.js';
import type { Decision } from '../core/rules/decide.js';
import { PIPELINE_VERSION } from '../agents/pipeline.js';
import { j, now, type Db } from './db.js';

export type HubActionMode = 'SHADOW' | 'APPROVAL' | 'AUTO';
export const MAX_ACTION_ATTEMPTS = 3;
export const AI_TAG = `[AI investigator ${PIPELINE_VERSION}]`;

export function actionMode(v = process.env.HUB_ACTION_MODE): HubActionMode {
  const m = (v ?? 'SHADOW').toUpperCase();
  return m === 'APPROVAL' || m === 'AUTO' ? m : 'SHADOW';
}

export interface HubActionRow {
  id: number; investigation_id: number; sample_key: string; anomaly_id: string; occurrence_id: string; evidence_index: number;
  verdict: 'true_anomaly' | 'false_positive'; reason: string; mode: HubActionMode; status: string;
  confidence_score: number | null; eligibility: string | null; attempts: number; next_attempt_at: string | null;
  approved_by: string | null; approved_at: string | null; hub_response_json: string | null; last_error: string | null; created_at: string; updated_at: string;
}

const event = (db: Db, actionId: number, ev: string, actor: string, detail?: unknown) =>
  db.prepare('INSERT INTO hub_action_events (action_id, event, actor, detail_json) VALUES (?,?,?,?)').run(actionId, ev, actor, j(detail));

export function buildReason(d: Decision): string {
  const ev = d.supporting_evidence.slice(0, 4).join(' | ');
  return `${AI_TAG} score ${d.confidence_score}/100 · ${d.root_cause}${d.root_cause_detail ? `/${d.root_cause_detail}` : ''} · ${d.reason}${ev ? ` Evidence: ${ev}` : ''}`.slice(0, 1500);
}

/** Called after an investigation completes. Returns the action row (or null when the decision is manual review). */
export function prepareAction(db: Db, inv: { id: number; sample_key: string; anomaly_id: string; occurrence_id: string; evidence_index: number }, d: Decision | null, mode = actionMode()): HubActionRow | null {
  const verdict = d && d.classification !== 'NEEDS_MANUAL_REVIEW' && d.eligibility !== 'NONE' ? (d.classification === 'TRUE_ANOMALY' ? 'true_anomaly' : 'false_positive') : null;
  // A newer decision replaces any not-yet-submitted action that no longer matches it.
  const stale = db.prepare(`SELECT id FROM hub_actions WHERE sample_key=? AND status IN ('RECOMMENDED','PENDING_APPROVAL','QUEUED') ${verdict ? 'AND verdict<>?' : ''}`).all(...(verdict ? [inv.sample_key, verdict] : [inv.sample_key])) as { id: number }[];
  for (const s of stale) {
    db.prepare(`UPDATE hub_actions SET status='SUPERSEDED', last_error=?, updated_at=? WHERE id=?`).run(`superseded by investigation #${inv.id} (${d?.classification ?? 'no decision'})`, now(), s.id);
    event(db, s.id, 'superseded', 'system', { by_investigation: inv.id, classification: d?.classification ?? null });
  }
  if (!d || !verdict) return null;
  const existing = db.prepare('SELECT * FROM hub_actions WHERE sample_key=? AND verdict=?').get(inv.sample_key, verdict) as HubActionRow | undefined;
  if (existing && ['CONFIRMED', 'SUBMITTING', 'QUEUED'].includes(existing.status)) return existing; // never act twice
  const opposite = db.prepare(`SELECT id FROM hub_actions WHERE sample_key=? AND verdict<>? AND status IN ('CONFIRMED','SUBMITTING','QUEUED')`).get(inv.sample_key, verdict) as { id: number } | undefined;
  const status = opposite ? 'SKIPPED'
    : mode === 'SHADOW' ? 'RECOMMENDED'
    : mode === 'AUTO' && d.eligibility === 'AUTO' ? 'QUEUED'
    : 'PENDING_APPROVAL';
  const reason = buildReason(d);
  let id: number;
  if (existing) {
    db.prepare(`UPDATE hub_actions SET investigation_id=?, reason=?, mode=?, status=?, confidence_score=?, eligibility=?, attempts=0, next_attempt_at=?, last_error=?, updated_at=? WHERE id=?`)
      .run(inv.id, reason, mode, status, d.confidence_score, d.eligibility, status === 'QUEUED' ? now() : null, opposite ? `conflicts with action #${opposite.id}` : null, now(), existing.id);
    id = existing.id;
  } else {
    id = Number(db.prepare(`INSERT INTO hub_actions (investigation_id, sample_key, anomaly_id, occurrence_id, evidence_index, verdict, reason, mode, status, confidence_score, eligibility, next_attempt_at, last_error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(inv.id, inv.sample_key, inv.anomaly_id, inv.occurrence_id, inv.evidence_index, verdict, reason, mode, status, d.confidence_score, d.eligibility, status === 'QUEUED' ? now() : null, opposite ? `conflicts with action #${opposite.id}` : null).lastInsertRowid);
  }
  event(db, id, status === 'QUEUED' ? 'auto_queued' : status.toLowerCase(), 'system', { mode, eligibility: d.eligibility, score: d.confidence_score });
  return db.prepare('SELECT * FROM hub_actions WHERE id=?').get(id) as unknown as HubActionRow;
}

export function approveAction(db: Db, id: number, engineer: string, mode = actionMode()) {
  const a = db.prepare('SELECT * FROM hub_actions WHERE id=?').get(id) as HubActionRow | undefined;
  if (!a) throw Object.assign(new Error('action not found'), { status: 404 });
  if (mode === 'SHADOW') throw Object.assign(new Error('SHADOW mode: Hub writes are disabled. Set HUB_ACTION_MODE=APPROVAL to submit approved actions.'), { status: 409 });
  if (!['PENDING_APPROVAL', 'RECOMMENDED', 'FAILED'].includes(a.status)) throw Object.assign(new Error(`action is ${a.status}`), { status: 409 });
  db.prepare(`UPDATE hub_actions SET status='QUEUED', attempts=0, next_attempt_at=?, approved_by=?, approved_at=?, last_error=NULL, updated_at=? WHERE id=?`).run(now(), engineer, now(), now(), id);
  event(db, id, 'approved', engineer);
}

export function rejectAction(db: Db, id: number, engineer: string, note: string) {
  const a = db.prepare('SELECT * FROM hub_actions WHERE id=?').get(id) as HubActionRow | undefined;
  if (!a) throw Object.assign(new Error('action not found'), { status: 404 });
  if (['CONFIRMED', 'SUBMITTING'].includes(a.status)) throw Object.assign(new Error(`action is ${a.status}`), { status: 409 });
  db.prepare(`UPDATE hub_actions SET status='REJECTED', last_error=?, updated_at=? WHERE id=?`).run(note.slice(0, 500), now(), id);
  event(db, id, 'rejected', engineer, { note });
}

/** Pre-submit checks against live Hub data and our own latest decision. Returns a reason to skip, or null. */
async function preflight(db: Db, hub: HubSource, a: HubActionRow): Promise<string | null> {
  const inv = db.prepare('SELECT classification, pipeline_version, outcome_json FROM investigations WHERE id=?').get(a.investigation_id) as { classification: string; pipeline_version: string; outcome_json: string } | undefined;
  if (!inv) return 'investigation no longer exists';
  const want = a.verdict === 'true_anomaly' ? 'TRUE_ANOMALY' : 'FALSE_ANOMALY';
  if (inv.classification !== want) return `latest decision is ${inv.classification}, not ${want}`;
  const o = JSON.parse(inv.outcome_json ?? '{}');
  if (o.product?.combined !== 'MATCH') return 'product identity is not established';
  const anomaly = await hub.getAnomaly(a.anomaly_id);
  if (!anomaly?.id) return 'anomaly not found in Anomaly Hub';
  const occ = (await hub.getOccurrences(a.anomaly_id)).find((x) => x.id === a.occurrence_id);
  if (!occ) return 'occurrence not found in Anomaly Hub';
  const ev = parseEvidence(occ.evidence_with_reasoning);
  const sample = ev[a.evidence_index];
  if (!sample) return 'evidence index out of range';
  const was = o.context?.evidence;
  if (was && (screenshotUrlOf(sample) ?? sample.url) !== (screenshotUrlOf(was) ?? was.url)) return 'the sample in the Hub changed since it was investigated';
  const labels = Array.isArray(occ.sample_classifications) ? occ.sample_classifications : typeof occ.sample_classifications === 'string' ? safeJson(occ.sample_classifications) : null;
  const label = Array.isArray(labels) ? labels[a.evidence_index] : null;
  if (label && typeof label === 'object' && (label as any).verdict) return `an engineer already labelled this sample (${(label as any).verdict})`;
  // The Hub's review-signal upsert would silently replace an engineer's signal on this sample, and there is no read API
  // for signals. So the AI does not write to anomalies that show any engineer review activity.
  if (anomaly.review_status) return `the anomaly is already reviewed (${anomaly.review_status}); the AI does not add signals to reviewed anomalies`;
  const fbs = (anomaly as any).feedbacks;
  if (Array.isArray(fbs) && fbs.length) return 'the anomaly has engineer feedback; the AI does not add signals to reviewed anomalies';
  return null;
}
const safeJson = (s: string) => { try { return JSON.parse(s); } catch { return null; } };

export async function submitAction(db: Db, hub: HubSource, writer: HubWriter, a: HubActionRow, mode = actionMode()): Promise<string> {
  if (mode === 'SHADOW') return 'shadow';
  db.prepare(`UPDATE hub_actions SET status='SUBMITTING', attempts=attempts+1, updated_at=? WHERE id=? AND status='QUEUED'`).run(now(), a.id);
  const attempt = a.attempts + 1;
  try {
    const skip = await preflight(db, hub, a);
    if (skip) {
      db.prepare(`UPDATE hub_actions SET status='SKIPPED', last_error=?, updated_at=? WHERE id=?`).run(skip, now(), a.id);
      event(db, a.id, 'skipped', 'system', { reason: skip });
      return 'skipped';
    }
    const s: ReviewSignal = { occurrence_id: a.occurrence_id, evidence_index: a.evidence_index, verdict: a.verdict, fpReason: a.reason, scope_type: 'generic' };
    event(db, a.id, 'submit', 'system', { attempt, endpoint: `POST /api/anomalies/${a.anomaly_id}/review-signal`, verdict: a.verdict });
    const r = await writer.submitReviewSignal(a.anomaly_id, s);
    const c = confirmsSignal(a.anomaly_id, s, r);
    if (c.confirmed) {
      db.prepare(`UPDATE hub_actions SET status='CONFIRMED', hub_response_json=?, last_error=NULL, updated_at=? WHERE id=?`).run(j(r.body), now(), a.id);
      event(db, a.id, 'confirmed', 'anomaly-hub', { why: c.why });
      return 'confirmed';
    }
    const transient = r.status >= 500 || r.status === 429;
    throw Object.assign(new Error(`Hub did not confirm: ${c.why}${typeof r.body === 'object' && r.body && 'detail' in (r.body as any) ? ` — ${(r.body as any).detail}` : ''}`), { transient, body: r.body });
  } catch (e) {
    const err = e as Error & { transient?: boolean; body?: unknown };
    const transient = err.transient ?? !/not configured|HTTP 4\d\d/.test(err.message);
    const retry = transient && attempt < MAX_ACTION_ATTEMPTS;
    db.prepare(`UPDATE hub_actions SET status=?, last_error=?, hub_response_json=?, next_attempt_at=?, updated_at=? WHERE id=?`)
      .run(retry ? 'QUEUED' : 'FAILED', err.message.slice(0, 500), j(err.body ?? null), retry ? new Date(Date.now() + 30_000 * 2 ** (attempt - 1)).toISOString() : null, now(), a.id);
    event(db, a.id, retry ? 'retry_scheduled' : 'failed', 'system', { attempt, error: err.message });
    return retry ? 'retry' : 'failed';
  }
}

/** Submits QUEUED actions one at a time. Does nothing in SHADOW mode. */
export class HubActionWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private db: Db, private hub: HubSource, private writer: HubWriter, private mode = actionMode(), private log: Pick<Console, 'info' | 'warn' | 'error'> = console) {}
  start(ms = 3000) {
    this.db.prepare(`UPDATE hub_actions SET status='QUEUED', updated_at=? WHERE status='SUBMITTING'`).run(now()); // resume after restart
    if (this.mode !== 'SHADOW') this.timer = setInterval(() => void this.tick(), ms);
    return this;
  }
  stop() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.running || this.mode === 'SHADOW') return;
    this.running = true;
    try {
      const a = this.db.prepare(`SELECT * FROM hub_actions WHERE status='QUEUED' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY id LIMIT 1`).get(now()) as HubActionRow | undefined;
      if (a) this.log.info(`[hub-action] #${a.id} ${a.verdict} → ${await submitAction(this.db, this.hub, this.writer, a, this.mode)}`);
    } finally { this.running = false; }
  }
}

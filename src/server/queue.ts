// Job queue over the investigations table: controlled concurrency, retries with exponential backoff,
// resume after restart (RUNNING → QUEUED), and idempotency via UNIQUE(sample_key, pipeline_version).
import type { SampleKey } from '../core/types.js';
import { sampleKeyString } from '../core/types.js';
import { investigate, PIPELINE_VERSION, type PipelineDeps, type InvestigationOutcome } from '../agents/pipeline.js';
import { j, now, type Db } from './db.js';
import { prepareAction } from './hubActions.js';
import { screenshotEvidence } from '../core/evidence/aiReason.js';
import { domStatus, fullExplanation, screenshotStatus } from '../core/evidence/validation.js';
import { NOT_WEB_RETAILER } from '../core/config/retailers.js';

export const MAX_ATTEMPTS = 3;

export function enqueue(db: Db, key: SampleKey, opts: { force?: boolean; holdUntil?: string } = {}): { id: number; created: boolean; requeued: boolean } {
  const sk = sampleKeyString(key);
  const existing = db.prepare('SELECT id, status FROM investigations WHERE sample_key = ? AND pipeline_version = ?').get(sk, PIPELINE_VERSION) as { id: number; status: string } | undefined;
  if (existing) {
    const rerun = opts.force ? !['QUEUED', 'RUNNING'].includes(existing.status) : existing.status === 'FAILED';
    if (rerun) db.prepare(`UPDATE investigations SET status='QUEUED', attempts=0, last_error=NULL, next_run_at=?, updated_at=? WHERE id=?`).run(opts.holdUntil ?? now(), now(), existing.id);
    return { id: existing.id, created: false, requeued: rerun };
  }
  const r = db.prepare('INSERT INTO investigations (sample_key, pipeline_version, anomaly_id, occurrence_id, evidence_index, next_run_at) VALUES (?,?,?,?,?,?)')
    .run(sk, PIPELINE_VERSION, key.anomalyId, key.occurrenceId, key.evidenceIndex, opts.holdUntil ?? now());
  return { id: Number(r.lastInsertRowid), created: true, requeued: false };
}

/** What the uploaded file / Anomaly Hub says about a sample, stored before it runs (lists, filters, reports). */
export interface SampleMeta { retailer?: string | null; attribute?: string | null; issue_type?: string | null; product_no?: string | null; current_value?: string | null }

/** Fill the listing columns of a queued sample; the pipeline overwrites them with what it finds. */
export function tagSample(db: Db, id: number, m: SampleMeta) {
  db.prepare(`UPDATE investigations SET retailer=COALESCE(retailer,?), attribute=COALESCE(attribute,?), issue_type=COALESCE(issue_type,?) WHERE id=?`)
    .run(m.retailer ?? null, m.attribute ?? null, m.issue_type ?? null, id);
}

/**
 * Record a sample of an app / 3P / API retailer that has no screenshot. It is never queued: status NOT_WEB_RETAILER is
 * not picked by the worker, not a failure and not a classification. The Hub evidence is kept for reports.
 * An earlier row of the same sample that is waiting or failed is converted; finished or running rows are left alone.
 */
export function recordNotWebRetailer(db: Db, key: SampleKey, m: SampleMeta & { channel: string; evidence: unknown }): { id: number; created: boolean } {
  const sk = sampleKeyString(key);
  const outcome = j({ status: NOT_WEB_RETAILER, skipped: { reason: m.channel === 'WEB' ? 'No screenshot URL in the Anomaly Hub evidence (only a product number), so the sample was not investigated' : `${m.channel} retailer sample without a screenshot URL, so it was not investigated`, channel: m.channel, evidence: m.evidence } });
  const existing = db.prepare('SELECT id, status FROM investigations WHERE sample_key = ? AND pipeline_version = ?').get(sk, PIPELINE_VERSION) as { id: number; status: string } | undefined;
  if (existing) {
    if (['QUEUED', 'FAILED'].includes(existing.status))
      db.prepare(`UPDATE investigations SET status=?, attempts=0, last_error=NULL, classification=NULL, root_cause=NULL, confidence=NULL, rule_id=NULL, confidence_score=NULL, eligibility=NULL,
        retailer=?, attribute=?, issue_type=?, product_no=COALESCE(product_no,?), current_value=?, outcome_json=?, updated_at=? WHERE id=?`)
        .run(NOT_WEB_RETAILER, m.retailer ?? null, m.attribute ?? null, m.issue_type ?? null, m.product_no ?? null, m.current_value ?? null, outcome, now(), existing.id);
    return { id: existing.id, created: false };
  }
  const r = db.prepare(`INSERT INTO investigations (sample_key, pipeline_version, anomaly_id, occurrence_id, evidence_index, status, retailer, attribute, issue_type, product_no, current_value, outcome_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(sk, PIPELINE_VERSION, key.anomalyId, key.occurrenceId, key.evidenceIndex, NOT_WEB_RETAILER,
    m.retailer ?? null, m.attribute ?? null, m.issue_type ?? null, m.product_no ?? null, m.current_value ?? null, outcome);
  return { id: Number(r.lastInsertRowid), created: true };
}

function persist(db: Db, id: number, attempt: number, o: InvestigationOutcome) {
  const ins = db.prepare('INSERT INTO agent_results (investigation_id, attempt, agent, status, started_at, finished_at, input_json, output_json, notes_json, errors_json) VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const r of o.runs) ins.run(id, attempt, r.agent, r.status, r.startedAt, r.finishedAt, j(r.input), j(r.data), j(r.notes), j(r.errors));
  const c = o.context, d = o.decision;
  const label = c?.engineer_sample_label;
  db.prepare(`UPDATE investigations SET retailer=?, country=?, attribute=?, issue_type=?, product_no=?, product_name=?, product_url=?, detected_at=?, current_value=?,
    classification=?, root_cause=?, confidence=?, rule_id=?, confidence_score=?, eligibility=?, stage=?, hub_review_status=?, hub_sample_label=?, vision_provider=?, ai_reason=?, ai_reason_status=?, explanation=?, screenshot_evidence=?, screenshot_status=?, dom_status=?, dom_value=?, dom_path=?, outcome_json=?, updated_at=? WHERE id=?`).run(
    c?.anomaly.retailer ?? null, c?.docs?.country ?? null, c?.attribute ?? null, c?.anomaly.issue_type ?? null,
    c?.productNo ?? c?.docs?.productNo ?? null, c?.docs?.name ?? null, c?.docs?.productUrl ?? null,
    o.anomaly_date?.ts ?? c?.anchor ?? null,
    // The value the crawler stored for the anomaly-date crawl (the one compared with the screenshot).
    (o.anomaly_date && o.anomaly_date.extracted.value != null ? String(o.anomaly_date.extracted.value) : null)?.slice(0, 120) ?? null,
    d?.classification ?? null, d?.root_cause ?? null, d?.confidence ?? null, d?.rule_id ?? null, d?.confidence_score ?? null, d?.eligibility ?? null, d ? o.stage : null,
    c?.anomaly.review_status ?? null, label == null ? null : typeof label === 'string' ? label : JSON.stringify(label),
    o.screenshots?.provider ?? null, typeof c?.evidence.reasoning === 'string' ? c.evidence.reasoning : null, o.reason_check?.assessment?.status ?? null, fullExplanation(o) || null, screenshotEvidence(o) || null, screenshotStatus(o) || null, domStatus(o) || null, o.jsonld?.value ?? null, o.jsonld?.path ?? null, j({ ...o, runs: undefined }), now(), id);
}

export class Worker {
  private active = 0;
  private timer: NodeJS.Timeout | null = null;
  constructor(private db: Db, private deps: PipelineDeps, private concurrency = 2, private log = console) {}

  start(intervalMs = 1000) {
    const n = this.db.prepare(`UPDATE investigations SET status='QUEUED', updated_at=? WHERE status='RUNNING'`).run(now()).changes;
    if (n) this.log.info(`[queue] resumed ${n} interrupted investigation(s)`);
    this.timer = setInterval(() => this.tick(), intervalMs);
    return this;
  }
  stop() { if (this.timer) clearInterval(this.timer); }
  get busy() { return this.active; }

  tick() {
    while (this.active < this.concurrency) {
      const row = this.db.prepare(`SELECT id, anomaly_id, occurrence_id, evidence_index, attempts, runs FROM investigations WHERE status='QUEUED' AND next_run_at <= ? ORDER BY id LIMIT 1`).get(now()) as any;
      if (!row) return;
      // claim atomically
      const claimed = this.db.prepare(`UPDATE investigations SET status='RUNNING', attempts=attempts+1, runs=runs+1, updated_at=? WHERE id=? AND status='QUEUED'`).run(now(), row.id).changes;
      if (!claimed) continue;
      this.active++;
      this.runOne(row.id, { anomalyId: row.anomaly_id, occurrenceId: row.occurrence_id, evidenceIndex: row.evidence_index }, row.attempts + 1, row.runs + 1)
        .finally(() => { this.active--; });
    }
  }

  async runOne(id: number, key: SampleKey, attempt: number, run = attempt) {
    const t0 = Date.now();
    let o: InvestigationOutcome;
    try { o = await investigate(this.deps, key); } catch (e) { o = { status: 'FAILED', context: null, history: null, screenshots: null, product: null, decision: null, anomaly_date: null, dom: null, jsonld: null, reason_check: null, stage: 1, reinvestigation: null, runs: [], error: (e as Error).message }; }
    persist(this.db, id, run, o);
    // Any failed agent (Hub/Databricks/GCS/vision transient errors) → retry; a decision is never made on a failed agent.
    const failed = o.runs.filter((r) => r.status === 'FAILED');
    if (o.status === 'FAILED' || failed.length) {
      const err = o.error || failed.map((r) => `${r.agent}: ${r.errors.join('; ')}`).join(' | ') || 'unknown error';
      // Auth/config errors will not fix themselves: fail fast with a clear message instead of retrying.
      const permanent = /\b(401|403)\b|not configured|out of range|not found on anomaly/i.test(err);
      if (!permanent && attempt < MAX_ATTEMPTS) {
        const delay = 15_000 * 2 ** (attempt - 1);
        this.db.prepare(`UPDATE investigations SET status='QUEUED', last_error=?, next_run_at=?, classification=NULL, root_cause=NULL, confidence=NULL, rule_id=NULL, updated_at=? WHERE id=?`)
          .run(err, new Date(Date.now() + delay).toISOString(), now(), id);
        this.log.warn(`[queue] #${id} attempt ${attempt} failed, retry in ${delay / 1000}s: ${err}`);
      } else {
        this.db.prepare(`UPDATE investigations SET status='FAILED', last_error=?, classification=NULL, root_cause=NULL, confidence=NULL, rule_id=NULL, updated_at=? WHERE id=?`).run(err, now(), id);
        this.log.error(`[queue] #${id} failed after ${attempt} attempts: ${err}`);
      }
      return;
    }
    this.db.prepare(`UPDATE investigations SET status=?, last_error=NULL, updated_at=? WHERE id=?`).run(o.status, now(), id);
    if (o.status === 'COMPLETED') {
      try { prepareAction(this.db, { id, sample_key: sampleKeyString(key), anomaly_id: key.anomalyId, occurrence_id: key.occurrenceId, evidence_index: key.evidenceIndex }, o.decision); }
      catch (e) { this.log.error(`[hub-action] #${id} could not prepare action: ${(e as Error).message}`); }
    }
    this.log.info(`[queue] #${id} ${o.status} ${o.decision ? `${o.decision.classification}/${o.decision.root_cause}/${o.decision.confidence}` : ''} in ${Date.now() - t0} ms`);
  }
}

/** Release held jobs (used after a bulk history prefetch). */
export function release(db: Db, ids: number[]) {
  const st = db.prepare(`UPDATE investigations SET next_run_at=? WHERE id=? AND status='QUEUED'`);
  for (const id of ids) st.run(now(), id);
}

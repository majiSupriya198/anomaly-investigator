// REST API. Read-only toward Anomaly Hub, Databricks and GCS: the only writes are to the local SQLite store.
import express, { type Request, type Response, type NextFunction } from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { HubSource } from '../integrations/hub.js';
import { parseEvidence, screenshotUrlOf } from '../integrations/hub.js';
import { crawlRefFromUrl, fetchDocsJson } from '../integrations/gcs.js';
import { minusDays } from '../core/sql/history.js';
import { HISTORY_DAYS } from '../agents/history.js';
import type { HistoryRowSource } from '../agents/historySource.js';
import { IN_SCOPE_ATTRIBUTES, PIPELINE_VERSION } from '../agents/pipeline.js';
import { normAttr } from '../agents/investigation.js';
import type { Classification, RootCause } from '../core/types.js';
import { enqueue, release } from './queue.js';
import { accuracyReport, hubReviewToClass, type FeedbackRow } from './accuracy.js';
import { j, type Db } from './db.js';

export const CLASSIFICATIONS: Classification[] = ['TRUE_ANOMALY', 'FALSE_ANOMALY', 'NEEDS_MANUAL_REVIEW'];
export const ROOT_CAUSES: RootCause[] = ['EXTRACTION_FAILURE', 'INCORRECT_EXTRACTION', 'VALUE_MISSING', 'LEGITIMATE_VALUE_CHANGE', 'WEBSITE_LOADING_ISSUE', 'LAZY_LOADING_ISSUE', 'WEBSITE_ERROR', 'LAYOUT_CHANGE', 'PRODUCT_MISMATCH', 'HISTORICAL_DATA_ISSUE', 'UNKNOWN'];
export const MVP_SCOPE = { retailers: ['Media-Markt-DE'], attributes: [...IN_SCOPE_ATTRIBUTES] };
export const BULK_MAX = 50;

const parse = (s: unknown) => (typeof s === 'string' ? JSON.parse(s) : null);
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const wrap = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
const str = (v: unknown, name: string, max = 200) => { if (typeof v !== 'string' || !v.trim() || v.length > max) throw new HttpError(400, `${name} required`); return v.trim(); };
const UUID = /^[0-9a-f-]{36}$/i;

export interface AppDeps { db: Db; hub: HubSource; history: HistoryRowSource; today: () => string; worker?: { busy: number }; log?: Pick<Console, 'info' | 'warn' | 'error'> }

function filters(q: Record<string, unknown>) {
  const where: string[] = [], args: (string | number)[] = [];
  const eq: Record<string, string> = { retailer: 'retailer', country: 'country', attribute: 'attribute', classification: 'classification', root_cause: 'root_cause', confidence: 'confidence', status: 'status', anomaly_id: 'anomaly_id' };
  for (const [k, col] of Object.entries(eq)) if (typeof q[k] === 'string' && q[k]) { where.push(`${col} = ?`); args.push(q[k] as string); }
  if (typeof q.detected_from === 'string' && q.detected_from) { where.push('detected_at >= ?'); args.push(q.detected_from); }
  if (typeof q.detected_to === 'string' && q.detected_to) { where.push('detected_at <= ?'); args.push(q.detected_to + 'T23:59:59.999Z'); }
  if (q.reviewed === 'yes') where.push('EXISTS (SELECT 1 FROM feedback f WHERE f.investigation_id = investigations.id)');
  if (q.reviewed === 'no') where.push('NOT EXISTS (SELECT 1 FROM feedback f WHERE f.investigation_id = investigations.id)');
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

export function createApp(deps: AppDeps) {
  const { db, hub } = deps;
  const log = deps.log ?? console;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '200kb' }));

  const getInv = (id: string) => {
    if (!/^\d+$/.test(id)) throw new HttpError(404, 'investigation not found');
    const row = db.prepare('SELECT * FROM investigations WHERE id = ?').get(Number(id)) as any;
    if (!row) throw new HttpError(404, 'investigation not found');
    return row;
  };
  const latestFeedback = (id: number) => db.prepare('SELECT * FROM feedback WHERE investigation_id = ? ORDER BY id DESC LIMIT 1').get(id) as any;

  app.get('/api/health', (_req, res) => res.json({ ok: true, pipeline_version: PIPELINE_VERSION, scope: MVP_SCOPE, worker_busy: deps.worker?.busy ?? null }));
  app.get('/api/meta', (_req, res) => res.json({ classifications: CLASSIFICATIONS, root_causes: ROOT_CAUSES, scope: MVP_SCOPE, bulk_max: BULK_MAX, pipeline_version: PIPELINE_VERSION }));

  // ---- Hub browsing (read-only proxy so the browser never talks to the Hub or holds its token)
  app.get('/api/hub/anomalies', wrap(async (req, res) => {
    const q: Record<string, string | number> = { limit: Math.min(Number(req.query.limit ?? 50), 200), offset: Number(req.query.offset ?? 0) };
    for (const k of ['retailer', 'attribute', 'issue_type', 'review_status', 'verdict', 'page_type']) if (typeof req.query[k] === 'string' && req.query[k]) q[k] = req.query[k] as string;
    const r = await hub.listAnomalies(q);
    res.json({ total: r.total, items: r.items.map(({ evidence_with_reasoning, ...a }: any) => ({ ...a, evidence_urls: undefined })) });
  }));
  app.get('/api/hub/anomalies/:anomalyId/occurrences', wrap(async (req, res) => {
    const id = String(req.params.anomalyId);
    if (!UUID.test(id)) throw new HttpError(400, 'invalid anomaly id');
    const occ = await hub.getOccurrences(id);
    res.json(occ.map((o) => ({ id: o.id, occurred_at: o.occurred_at, verdict: o.verdict, samples: parseEvidence(o.evidence_with_reasoning).length, has_sample_labels: Array.isArray(o.sample_classifications) })));
  }));

  // ---- Investigations
  const investigateOne = wrap(async (req, res) => {
    const anomalyId = str(req.body?.anomalyId, 'anomalyId', 64), occurrenceId = str(req.body?.occurrenceId, 'occurrenceId', 64);
    const evidenceIndex = Number(req.body?.evidenceIndex);
    if (!UUID.test(anomalyId) || !UUID.test(occurrenceId) || !Number.isInteger(evidenceIndex) || evidenceIndex < 0) throw new HttpError(400, 'invalid sample key');
    const r = enqueue(db, { anomalyId, occurrenceId, evidenceIndex }, { force: req.body?.force === true });
    res.status(r.created || r.requeued ? 202 : 200).json(r);
  });
  app.post('/api/anomalies/investigate', investigateOne);
  app.post('/api/investigations', investigateOne);

  app.post('/api/anomalies/bulk-investigate', wrap(async (req, res) => {
    const anomalyId = str(req.body?.anomalyId, 'anomalyId', 64);
    if (!UUID.test(anomalyId)) throw new HttpError(400, 'invalid anomaly id');
    const a = await hub.getAnomaly(anomalyId);
    // MVP guardrail: bulk only inside the verified scope.
    if (!MVP_SCOPE.retailers.includes(a.retailer) || !IN_SCOPE_ATTRIBUTES.has(normAttr(a.attribute)))
      throw new HttpError(422, `bulk investigation is limited to ${MVP_SCOPE.retailers.join(', ')} / ${MVP_SCOPE.attributes.join(', ')} during the MVP`);
    const occs = await hub.getOccurrences(anomalyId);
    const occ = req.body?.occurrenceId ? occs.find((o) => o.id === req.body.occurrenceId) : occs[0];
    if (!occ) throw new HttpError(404, 'occurrence not found');
    const ev = parseEvidence(occ.evidence_with_reasoning);
    const limit = Math.min(Number(req.body?.limit ?? BULK_MAX), BULK_MAX, ev.length);
    const keys = Array.from({ length: limit }, (_, i) => ({ anomalyId, occurrenceId: occ.id, evidenceIndex: i }));
    // Queue now (visible as pending) but hold until one batched history prefetch has warmed the cache.
    const ids = keys.map((k) => enqueue(db, k, { force: req.body?.force === true, holdUntil: new Date(Date.now() + 10 * 60_000).toISOString() }).id);
    res.status(202).json({ anomalyId, occurrenceId: occ.id, samples: keys.length, ids, note: 'Queued; samples start after one batched history prefetch.' });

    // Background: resolve productNos from docs_json and warm the history cache with ONE batched Databricks scan, then enqueue.
    (async () => {
      try {
        const docs = await Promise.all(ev.slice(0, limit).map(async (e) => { const ref = screenshotUrlOf(e) ? crawlRefFromUrl(screenshotUrlOf(e)!) : null; return ref ? (await fetchDocsJson(ref.docsUrl)).docs : null; }));
        const pnos = docs.map((d) => d?.productNo).filter(Boolean) as string[];
        const earliest = docs.map((d) => d?.gatherTimestamp?.slice(0, 10)).filter(Boolean).sort()[0] ?? deps.today();
        if (pnos.length) await deps.history.prefetch(a.retailer, pnos, minusDays(earliest, HISTORY_DAYS), deps.today());
        log.info(`[bulk] prefetched history for ${pnos.length} products of ${anomalyId}`);
      } catch (e) { log.warn(`[bulk] prefetch failed (samples will query individually): ${(e as Error).message}`); }
      release(db, ids);
    })();
  }));

  app.get('/api/investigations', wrap(async (req, res) => {
    const f = filters(req.query as Record<string, unknown>);
    const limit = Math.min(Number(req.query.limit ?? 100), 500), offset = Number(req.query.offset ?? 0);
    const rows = db.prepare(`SELECT id, sample_key, anomaly_id, occurrence_id, evidence_index, status, attempts, last_error, retailer, country, attribute, issue_type, product_no, product_name, detected_at, current_value,
      classification, root_cause, confidence, rule_id, hub_review_status, vision_provider, updated_at,
      (SELECT engineer_classification FROM feedback f WHERE f.investigation_id = investigations.id ORDER BY f.id DESC LIMIT 1) AS engineer_classification
      FROM investigations ${f.sql} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...f.args, limit, offset);
    const total = (db.prepare(`SELECT COUNT(*) n FROM investigations ${f.sql}`).get(...f.args) as any).n;
    res.json({ total, items: rows });
  }));

  // Spec names these /api/anomalies/:id/*; the id is the investigation (sample) id. Both prefixes are served.
  const r = express.Router();
  r.get('/:id', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    const { outcome_json, ...rest } = row;
    const o = parse(outcome_json);
    res.json({ ...rest, context: o?.context ?? null, product: o?.product ?? null, decision: o?.decision ?? null, latest_feedback: latestFeedback(row.id) ?? null });
  }));
  r.get('/:id/history', wrap((req, res) => {
    const o = parse(getInv(String(req.params.id)).outcome_json);
    res.json(o?.history ?? null);
  }));
  r.get('/:id/screenshots', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    const s = parse(row.outcome_json)?.screenshots;
    if (!s) return res.json(null);
    res.json({ ...s, shots: s.shots.map((x: any) => ({ ...x, crop_file: undefined, crop_url: x.crop_file ? `/api/investigations/${row.id}/screenshots/${x.role}/crop` : null, finding: s.vision.shots.find((v: any) => v.role === x.role) ?? null })) });
  }));
  r.get('/:id/screenshots/:role/crop', wrap((req, res) => {
    const s = parse(getInv(String(req.params.id)).outcome_json)?.screenshots;
    const shot = s?.shots.find((x: any) => x.role === req.params.role);
    if (!shot?.crop_file || !existsSync(shot.crop_file)) throw new HttpError(404, 'crop not available');
    res.sendFile(path.resolve(shot.crop_file), { dotfiles: 'allow', headers: { 'cache-control': 'private, max-age=3600' } });
  }));
  r.get('/:id/agent-results', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    const attempt = (db.prepare('SELECT MAX(attempt) a FROM agent_results WHERE investigation_id = ?').get(row.id) as any)?.a;
    const rows = db.prepare('SELECT * FROM agent_results WHERE investigation_id = ? AND attempt = ? ORDER BY id').all(row.id, attempt ?? 0) as any[];
    res.json({ run: attempt, results: rows.map((x) => ({ agent: x.agent, status: x.status, started_at: x.started_at, finished_at: x.finished_at, input: parse(x.input_json), output: parse(x.output_json), notes: parse(x.notes_json), errors: parse(x.errors_json) })) });
  }));
  r.get('/:id/validation', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    const fb = latestFeedback(row.id);
    const hubClass = hubReviewToClass(row.hub_review_status);
    res.json({
      ai: { classification: row.classification, root_cause: row.root_cause, confidence: row.confidence, rule_id: row.rule_id },
      engineer_feedback: fb ? { classification: fb.engineer_classification, root_cause: fb.engineer_root_cause, agrees: !!fb.agrees, reason: fb.reason, engineer: fb.engineer, at: fb.created_at } : null,
      hub_anomaly_review: { review_status: row.hub_review_status, as_class: hubClass, agrees: hubClass && row.classification ? hubClass === row.classification : null, note: 'Anomaly-level review covers all samples; weak label.' },
      hub_sample_label: row.hub_sample_label,
    });
  }));
  r.get('/:id/feedback', wrap((req, res) => res.json(db.prepare('SELECT * FROM feedback WHERE investigation_id = ? ORDER BY id DESC').all(getInv(String(req.params.id)).id))));
  r.post('/:id/feedback', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    if (row.status !== 'COMPLETED') throw new HttpError(409, 'investigation is not completed');
    const engineer = str(req.body?.engineer, 'engineer', 120);
    const ec = req.body?.engineer_classification;
    if (!CLASSIFICATIONS.includes(ec)) throw new HttpError(400, 'engineer_classification invalid');
    const erc = req.body?.engineer_root_cause ?? null;
    if (erc !== null && !ROOT_CAUSES.includes(erc)) throw new HttpError(400, 'engineer_root_cause invalid');
    const agrees = ec === row.classification;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 4000) : null;
    if (!agrees && !reason?.trim()) throw new HttpError(400, 'reason is required when you disagree with the AI classification');
    const o = parse(row.outcome_json);
    const shots = o?.screenshots?.shots?.map((s: any) => ({ role: s.role, url: s.url, ts: s.ts, extracted: s.extracted })) ?? [];
    const h = o?.history?.stats;
    const hist = h ? { success_pct: h.success_pct, baseline: h.stable_baseline_value, reliability: h.baseline_reliability, last_success: h.last_success_before_anchor, first_failure: h.first_failure_at_or_after, latest: h.latest } : null;
    const ins = db.prepare(`INSERT INTO feedback (investigation_id, anomaly_id, sample_key, retailer, attribute, ai_classification, ai_root_cause, ai_confidence, ai_rule_id, pipeline_version,
      engineer_classification, engineer_root_cause, agrees, reason, screenshot_refs_json, historical_evidence_json, engineer) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      row.id, row.anomaly_id, row.sample_key, row.retailer, row.attribute, row.classification, row.root_cause, row.confidence, row.rule_id, row.pipeline_version,
      ec, erc, agrees ? 1 : 0, reason, j(shots), j(hist), engineer);
    const feedbackId = Number(ins.lastInsertRowid);
    let proposalId: number | null = null;
    if (typeof req.body?.rule_proposal === 'string' && req.body.rule_proposal.trim()) {
      const target = ['DETERMINISTIC_RULE', 'RETAILER_CONFIG', 'VISION_PROMPT', 'THRESHOLD'].includes(req.body?.rule_target) ? req.body.rule_target : 'DETERMINISTIC_RULE';
      proposalId = Number(db.prepare('INSERT INTO rule_proposals (feedback_id, retailer, attribute, target, description, proposed_by) VALUES (?,?,?,?,?,?)')
        .run(feedbackId, row.retailer, row.attribute, target, req.body.rule_proposal.slice(0, 4000), engineer).lastInsertRowid);
    }
    res.status(201).json({ id: feedbackId, agrees, rule_proposal_id: proposalId });
  }));
  r.post('/:id/rerun', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    res.status(202).json(enqueue(db, { anomalyId: row.anomaly_id, occurrenceId: row.occurrence_id, evidenceIndex: row.evidence_index }, { force: true }));
  }));
  app.use('/api/investigations', r);
  app.use('/api/anomalies', r);

  // ---- Rule proposals (review only; approval records a decision, it does not change production rules)
  app.get('/api/rule-proposals', (_req, res) => res.json(db.prepare('SELECT * FROM rule_proposals ORDER BY id DESC').all()));
  app.post('/api/rule-proposals/:id/review', wrap((req, res) => {
    const status = req.body?.status;
    if (!['APPROVED', 'REJECTED'].includes(status)) throw new HttpError(400, 'status must be APPROVED or REJECTED');
    const reviewer = str(req.body?.reviewer, 'reviewer', 120);
    const p = db.prepare('SELECT * FROM rule_proposals WHERE id = ?').get(Number(req.params.id)) as any;
    if (!p) throw new HttpError(404, 'proposal not found');
    if (p.proposed_by === reviewer) throw new HttpError(409, 'a proposal must be reviewed by someone other than its author');
    db.prepare('UPDATE rule_proposals SET status=?, reviewed_by=?, review_note=?, reviewed_at=? WHERE id=?').run(status, reviewer, typeof req.body?.note === 'string' ? req.body.note.slice(0, 2000) : null, new Date().toISOString(), p.id);
    res.json({ ok: true });
  }));

  // ---- Dashboard
  app.get('/api/dashboard/summary', wrap((req, res) => {
    const f = filters(req.query as Record<string, unknown>);
    const one = (extra: string, args: unknown[] = []) => (db.prepare(`SELECT COUNT(*) n FROM investigations ${f.sql ? f.sql + ' AND ' : 'WHERE '} ${extra}`).get(...f.args, ...(args as any[])) as any).n as number;
    const fbRows = db.prepare(`SELECT fb.ai_classification, fb.engineer_classification FROM feedback fb JOIN (SELECT investigation_id, MAX(id) mid FROM feedback GROUP BY investigation_id) l ON l.mid = fb.id
      JOIN investigations ON investigations.id = fb.investigation_id ${f.sql}`).all(...f.args) as any[];
    const hubRows = db.prepare(`SELECT classification, hub_review_status FROM investigations ${f.sql ? f.sql + ' AND ' : 'WHERE '} status='COMPLETED' AND hub_review_status IS NOT NULL`).all(...f.args) as any[];
    const hubComparable = hubRows.filter((r) => hubReviewToClass(r.hub_review_status) && r.classification !== 'NEEDS_MANUAL_REVIEW');
    const byRoot = db.prepare(`SELECT root_cause, COUNT(*) n FROM investigations ${f.sql ? f.sql + ' AND ' : 'WHERE '} root_cause IS NOT NULL GROUP BY root_cause ORDER BY n DESC`).all(...f.args);
    res.json({
      processed: one(`status IN ('COMPLETED','OUT_OF_SCOPE')`),
      true_anomalies: one(`classification = 'TRUE_ANOMALY'`),
      false_anomalies: one(`classification = 'FALSE_ANOMALY'`),
      needs_manual_review: one(`classification = 'NEEDS_MANUAL_REVIEW'`),
      website_loading_issues: one(`root_cause IN ('WEBSITE_LOADING_ISSUE','LAZY_LOADING_ISSUE')`),
      pending: one(`status IN ('QUEUED','RUNNING')`),
      failed: one(`status = 'FAILED'`),
      out_of_scope: one(`status = 'OUT_OF_SCOPE'`),
      by_root_cause: byRoot,
      validation: {
        engineer_reviewed: fbRows.length,
        engineer_agreement_pct: (() => { const d = fbRows.filter((r) => r.ai_classification !== 'NEEDS_MANUAL_REVIEW'); return d.length ? Math.round((d.filter((r) => r.ai_classification === r.engineer_classification).length / d.length) * 1000) / 10 : null; })(),
        engineer_decided: fbRows.filter((r) => r.ai_classification !== 'NEEDS_MANUAL_REVIEW').length,
        hub_comparable: hubComparable.length,
        hub_agreement_pct: hubComparable.length ? Math.round((hubComparable.filter((r) => hubReviewToClass(r.hub_review_status) === r.classification).length / hubComparable.length) * 1000) / 10 : null,
      },
      filter_options: {
        retailers: (db.prepare('SELECT DISTINCT retailer v FROM investigations WHERE retailer IS NOT NULL').all() as any[]).map((r) => r.v),
        countries: (db.prepare('SELECT DISTINCT country v FROM investigations WHERE country IS NOT NULL').all() as any[]).map((r) => r.v),
        attributes: (db.prepare('SELECT DISTINCT attribute v FROM investigations WHERE attribute IS NOT NULL').all() as any[]).map((r) => r.v),
      },
    });
  }));
  app.get('/api/dashboard/accuracy', wrap((req, res) => {
    const f = filters(req.query as Record<string, unknown>);
    const fb = db.prepare(`SELECT fb.* FROM feedback fb JOIN (SELECT investigation_id, MAX(id) mid FROM feedback GROUP BY investigation_id) l ON l.mid = fb.id
      JOIN investigations ON investigations.id = fb.investigation_id ${f.sql} ORDER BY fb.id DESC`).all(...f.args) as unknown as (FeedbackRow & Record<string, unknown>)[];
    const completed = db.prepare(`SELECT classification FROM investigations ${f.sql ? f.sql + ' AND ' : 'WHERE '} status='COMPLETED'`).all(...f.args) as any[];
    res.json({ ...accuracyReport(fb, completed), recent: fb.slice(0, 50).map((x) => ({ ...x, screenshot_refs_json: undefined, historical_evidence_json: undefined })) });
  }));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    const st = (err as any).status ?? (err as any).statusCode;
    const status = err instanceof HttpError ? err.status : typeof st === 'number' && st >= 400 && st < 500 ? st : 500;
    if (status >= 500) log.error('[api]', err);
    // Never echo upstream response bodies or config; message only.
    res.status(status).json({ error: status >= 500 ? `internal error: ${err.message.slice(0, 200)}` : err.message });
  });
  return app;
}

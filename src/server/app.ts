// REST API. Read-only toward Anomaly Hub, Databricks and GCS: the only writes are to the local SQLite store.
import { recommendedValue } from '../core/evidence/validation.js';
import { approveAction, rejectAction, actionMode, type HubActionMode } from './hubActions.js';
import { clearData, ClearBlockedError } from './clear.js';
import type { HubWriter } from '../integrations/hubWriter.js';
import express, { type Request, type Response, type NextFunction } from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { HubSource } from '../integrations/hub.js';
import { parseEvidence, productNoHintOf, screenshotImageUrlOf, screenshotUrlOf } from '../integrations/hub.js';
import { crawlRefFromUrl, fetchDocsJson } from '../integrations/gcs.js';
import { minusDays } from '../core/sql/history.js';
import { HISTORY_DAYS } from '../agents/history.js';
import type { HistoryRowSource } from '../agents/historySource.js';
import { IN_SCOPE_ATTRIBUTES, IN_SCOPE_PAGE_TYPES, PIPELINE_VERSION } from '../agents/pipeline.js';
import { normAttr } from '../agents/investigation.js';
import { sampleKeyString, type Classification, type HubEvidence, type RootCause, type SampleKey } from '../core/types.js';
import { enqueue, recordNotWebRetailer, release, tagSample } from './queue.js';
import { NOT_WEB_RETAILER, retailerChannel, type RetailerChannel } from '../core/config/retailers.js';
import { parseAnomalyFile, filterTargets, summarizeTargets, MAX_UPLOAD_BYTES, type UploadTarget } from './upload.js';
import { accuracyReport, hubReviewToClass, type FeedbackRow } from './accuracy.js';
import { j, now, type Db } from './db.js';
import { reportCsv } from './report.js';

export const CLASSIFICATIONS: Classification[] = ['TRUE_ANOMALY', 'FALSE_ANOMALY', 'NEEDS_MANUAL_REVIEW'];
export const ROOT_CAUSES: RootCause[] = ['EXTRACTION_FAILURE', 'INCORRECT_EXTRACTION', 'VALUE_MISSING', 'LEGITIMATE_VALUE_CHANGE', 'WEBSITE_LOADING_ISSUE', 'LAZY_LOADING_ISSUE', 'WEBSITE_ERROR', 'LAYOUT_CHANGE', 'PRODUCT_MISMATCH', 'HISTORICAL_DATA_ISSUE', 'LEGITIMATE_WEBSITE_STATE_CHANGE', 'EXTRACTION_CORRECT', 'UNKNOWN'];
export const MVP_SCOPE = { retailers: 'all', attributes: [...IN_SCOPE_ATTRIBUTES] };
export const MAX_UPLOAD_ANOMALIES = 300, MAX_UPLOAD_SAMPLES = 1000;
export const BULK_MAX = 50;

async function pool<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (i < xs.length) { const k = i++; out[k] = await fn(xs[k]); } }));
  return out;
}
const parse = (s: unknown) => (typeof s === 'string' ? JSON.parse(s) : null);
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const wrap = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
const str = (v: unknown, name: string, max = 200) => { if (typeof v !== 'string' || !v.trim() || v.length > max) throw new HttpError(400, `${name} required`); return v.trim(); };
const UUID = /^[0-9a-f-]{36}$/i;

export interface AppDeps { writer?: HubWriter; actionMode?: HubActionMode; db: Db; hub: HubSource; history: HistoryRowSource; today: () => string; worker?: { busy: number }; log?: Pick<Console, 'info' | 'warn' | 'error'> }

/** Serial number and upload of a sample (its most recent upload, when it was uploaded more than once). */
const SERIAL_COLS = `(SELECT ui.serial_no FROM upload_items ui WHERE ui.investigation_id = investigations.id ORDER BY ui.upload_id DESC LIMIT 1) AS serial_no,
      (SELECT MAX(ui.upload_id) FROM upload_items ui WHERE ui.investigation_id = investigations.id) AS upload_id`;

function filters(q: Record<string, unknown>) {
  const where: string[] = [], args: (string | number)[] = [];
  const eq: Record<string, string> = { retailer: 'retailer', country: 'country', attribute: 'attribute', classification: 'classification', root_cause: 'root_cause', confidence: 'confidence', status: 'status', anomaly_id: 'anomaly_id', issue_type: 'issue_type' };
  for (const [k, col] of Object.entries(eq)) if (typeof q[k] === 'string' && q[k]) { where.push(`investigations.${col} = ?`); args.push(q[k] as string); }
  if (typeof q.detected_from === 'string' && q.detected_from) { where.push('investigations.detected_at >= ?'); args.push(q.detected_from); }
  if (typeof q.detected_to === 'string' && q.detected_to) { where.push('investigations.detected_at <= ?'); args.push(q.detected_to + 'T23:59:59.999Z'); }
  if (typeof q.upload_id === 'string' && /^\d+$/.test(q.upload_id)) { where.push('investigations.id IN (SELECT investigation_id FROM upload_items WHERE upload_id = ?)'); args.push(Number(q.upload_id)); }
  if (q.reviewed === 'yes') where.push('EXISTS (SELECT 1 FROM feedback f WHERE f.investigation_id = investigations.id)');
  // Default view: the current pipeline version only (older versions stay stored for comparison; ?version=all shows them).
  if (q.version !== 'all') { where.push('investigations.pipeline_version = ?'); args.push(typeof q.version === 'string' && q.version ? q.version : PIPELINE_VERSION); }
  if (q.reviewed === 'no') where.push('NOT EXISTS (SELECT 1 FROM feedback f WHERE f.investigation_id = investigations.id)');
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

export function createApp(deps: AppDeps) {
  const { db, hub } = deps;
  const log = deps.log ?? console;
  const app = express();
  app.disable('x-powered-by');
  const small = express.json({ limit: '200kb' });
  // Upload routes parse their own larger bodies.
  app.use((req, res, next) => (req.path.startsWith('/api/uploads') ? next() : small(req, res, next)));

  const getInv = (id: string) => {
    if (!/^\d+$/.test(id)) throw new HttpError(404, 'investigation not found');
    const row = db.prepare('SELECT * FROM investigations WHERE id = ?').get(Number(id)) as any;
    if (!row) throw new HttpError(404, 'investigation not found');
    return row;
  };
  const latestFeedback = (id: number) => db.prepare('SELECT * FROM feedback WHERE investigation_id = ? ORDER BY id DESC LIMIT 1').get(id) as any;

  app.get('/api/health', (_req, res) => res.json({ ok: true, pipeline_version: PIPELINE_VERSION, scope: MVP_SCOPE, worker_busy: deps.worker?.busy ?? null }));
  app.get('/api/meta', (_req, res) => res.json({ classifications: CLASSIFICATIONS, root_causes: ROOT_CAUSES, scope: MVP_SCOPE, bulk_max: BULK_MAX, pipeline_version: PIPELINE_VERSION, hub_action_mode: deps.actionMode ?? actionMode(), hub_writer_configured: !!deps.writer?.configured }));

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

  // ---- Resolve anomaly targets (from the picker or an uploaded file) into sample keys, then queue them.
  type ResolvedItem = { key: SampleKey; retailer: string; attribute: string; issue_type: string | null; evidence: HubEvidence; line: number };
  /** items: samples to investigate. notWeb: app / 3P / API retailer samples without a screenshot, recorded but never queued. */
  type Resolved = { anomalies: any[]; items: ResolvedItem[]; notWeb: (ResolvedItem & { channel: RetailerChannel })[] };
  async function resolveTargets(targets: UploadTarget[], opts: { samplesPerAnomaly?: number; includeOutOfScope?: boolean }): Promise<Resolved> {
    const byAnomaly = new Map<string, UploadTarget[]>();
    targets.forEach((t) => byAnomaly.set(t.anomalyId, [...(byAnomaly.get(t.anomalyId) ?? []), t]));
    if (!byAnomaly.size) throw new HttpError(422, 'no anomalies match the filters');
    if (byAnomaly.size > MAX_UPLOAD_ANOMALIES) throw new HttpError(422, `${byAnomaly.size} anomalies match; at most ${MAX_UPLOAD_ANOMALIES} per upload. Narrow the filters.`);
    const anomalies: any[] = [], items: ResolvedItem[] = [], notWeb: Resolved['notWeb'] = [];
    await pool([...byAnomaly], 4, async ([anomalyId, ts]) => {
      const row: any = { anomalyId, lines: ts.map((t) => t.line), samples_planned: 0 };
      anomalies.push(row);
      try {
        const a = await hub.getAnomaly(anomalyId);
        Object.assign(row, { retailer: a.retailer, attribute: normAttr(a.attribute), issue_type: a.issue_type, verdict: a.verdict, review_status: a.review_status, page_type: a.page_type, in_scope: IN_SCOPE_ATTRIBUTES.has(normAttr(a.attribute)) && IN_SCOPE_PAGE_TYPES.has(a.page_type) });
        if (!row.in_scope && !opts.includeOutOfScope) { row.skipped = !IN_SCOPE_ATTRIBUTES.has(row.attribute) ? `attribute ${row.attribute} is not supported (screenshot comparison is not meaningful for it)` : `${a.page_type} pages are not supported yet (product detail pages only)`; return; }
        const occs = await hub.getOccurrences(anomalyId);
        for (const t of ts) {
          const occ = t.occurrenceId ? occs.find((o) => o.id === t.occurrenceId) : occs[0];
          if (!occ) { row.error = t.occurrenceId ? `occurrence ${t.occurrenceId} not found` : 'anomaly has no occurrences'; continue; }
          const ev = parseEvidence(occ.evidence_with_reasoning);
          row.occurrence_id = occ.id; row.occurred_at = occ.occurred_at; row.samples_available = ev.length;
          const idxs = t.evidenceIndex !== undefined ? (t.evidenceIndex < ev.length ? [t.evidenceIndex] : []) : Array.from({ length: Math.min(ev.length, opts.samplesPerAnomaly ?? ev.length) }, (_, i) => i);
          if (t.evidenceIndex !== undefined && !idxs.length) row.error = `sample ${t.evidenceIndex} out of range (${ev.length} samples)`;
          const channel = retailerChannel(a.retailer);
          for (const i of idxs) {
            const it: ResolvedItem = { key: { anomalyId, occurrenceId: occ.id, evidenceIndex: i }, retailer: a.retailer, attribute: normAttr(a.attribute), issue_type: a.issue_type ?? null, evidence: ev[i]!, line: t.line };
            // Checked here, before anything is queued: no screenshot on an app / 3P / API retailer means nothing to compare.
            // No screenshot = not a web retailer, whatever the retailer is called (e.g. Albertsons-US evidence holds only a
            // product number). Checked here, before anything is queued: there is nothing to compare the value with.
            if (!screenshotImageUrlOf(ev[i]!)) { notWeb.push({ ...it, channel }); row.samples_not_web = (row.samples_not_web ?? 0) + 1; }
            else { items.push(it); row.samples_planned++; }
          }
          if (channel !== 'WEB') row.channel = channel;
          if (row.samples_not_web && !row.samples_planned) row.not_web = true; // every sample of this anomaly is ignored
        }
      } catch (e) { row.error = /404/.test((e as Error).message) ? 'not found in Anomaly Hub' : (e as Error).message.slice(0, 200); }
    });
    // de-duplicate samples requested twice
    // Anomalies resolve in parallel; put samples back in file order (line, then occurrence and sample number) so serial
    // numbers follow the file.
    const order = (x: ResolvedItem, y: ResolvedItem) => x.line - y.line || x.key.occurrenceId.localeCompare(y.key.occurrenceId) || x.key.evidenceIndex - y.key.evidenceIndex;
    const seen = new Set<string>();
    const dedupe = <T extends ResolvedItem>(xs: T[]) => xs.sort(order).filter((it) => { const k = sampleKeyString(it.key); if (seen.has(k)) return false; seen.add(k); return true; });
    return { anomalies: anomalies.sort((x, y) => x.lines[0] - y.lines[0]), items: dedupe(items), notWeb: dedupe(notWeb) };
  }

  /** Record app / 3P / API samples without a screenshot as NOT_WEB_RETAILER (never queued). Returns their ids in order. */
  function recordNotWeb(xs: Resolved['notWeb']): number[] {
    return xs.map((it) => recordNotWebRetailer(db, it.key, { retailer: it.retailer, attribute: it.attribute, issue_type: it.issue_type, channel: it.channel, evidence: it.evidence,
      product_no: productNoHintOf(it.evidence) ?? null, current_value: it.evidence.attribute_value == null ? null : String(it.evidence.attribute_value).slice(0, 120) }).id);
  }

  /** Samples held for a history prefetch: investigation id → when it starts at the latest and what it waits for. */
  const prefetchHolds = new Map<number, { until: string; group: string; position: number; groups: number }>();
  const prefetchRuns: { id: number; started_at: string; groups: number; done: number; current: string | null; samples: number }[] = [];
  let prefetchSeq = 0;

  /**
   * Queue samples held, warm the history cache with one batched Databricks scan per retailer and attribute, and release
   * each group's samples as soon as its own scan is done (the hold is a safety net if a scan hangs).
   */
  function queueWithPrefetch(items: Resolved['items'], force: boolean): number[] {
    const until = new Date(Date.now() + 15 * 60_000).toISOString();
    const ids = items.map((it) => { const id = enqueue(db, it.key, { force, holdUntil: until }).id; tagSample(db, id, { retailer: it.retailer, attribute: it.attribute, issue_type: it.issue_type }); return id; });
    // One scan per retailer and attribute: the attribute's own column is part of the query.
    const groups = new Map<string, { retailer: string; attribute: string; items: Resolved['items']; ids: number[] }>();
    items.forEach((it, i) => {
      const k = `${it.retailer}\u0000${it.attribute}`;
      const g = groups.get(k) ?? { retailer: it.retailer, attribute: String(it.attribute ?? ''), items: [], ids: [] };
      g.items.push(it); g.ids.push(ids[i]!); groups.set(k, g);
    });
    const list = [...groups.values()];
    list.forEach((g, gi) => g.ids.forEach((id) => prefetchHolds.set(id, { until, group: `${g.retailer} · ${g.attribute}`, position: gi + 1, groups: list.length })));
    const run = { id: ++prefetchSeq, started_at: now(), groups: list.length, done: 0, current: null as string | null, samples: ids.length };
    prefetchRuns.push(run);
    log.info(`[prefetch] run ${run.id}: ${ids.length} samples in ${list.length} retailer/attribute groups`);
    const stillQueued = (gids: number[]) => gids.filter((id) => (db.prepare(`SELECT 1 FROM investigations WHERE id=? AND status='QUEUED'`).get(id)));
    (async () => {
      for (const [gi, g] of list.entries()) {
        const label = `${g.retailer} ${g.attribute} (${gi + 1}/${list.length})`;
        run.current = `${g.retailer} · ${g.attribute}`;
        const live = stillQueued(g.ids);
        if (!live.length) { log.info(`[prefetch] ${label}: skipped, its samples were cleared or already ran`); }
        else {
          const t0 = Date.now();
          try {
            const docs = await pool(g.items, 8, async (it) => { const u = screenshotUrlOf(it.evidence); const ref = u ? crawlRefFromUrl(u) : null; return ref ? (await fetchDocsJson(ref.docsUrl)).docs : null; });
            const pnos = docs.map((d) => d?.productNo).filter(Boolean) as string[];
            const earliest = docs.map((d) => d?.gatherTimestamp?.slice(0, 10)).filter(Boolean).sort()[0] ?? deps.today();
            if (pnos.length) await deps.history.prefetch(g.retailer, pnos, minusDays(earliest, HISTORY_DAYS), deps.today(), g.attribute);
            log.info(`[prefetch] ${label}: history for ${new Set(pnos).size} products in ${Math.round((Date.now() - t0) / 1000)} s; releasing ${live.length} samples`);
          } catch (e) { log.warn(`[prefetch] ${label} failed (samples will query individually): ${(e as Error).message}`); }
          release(db, live);
        }
        g.ids.forEach((id) => prefetchHolds.delete(id));
        run.done++;
      }
      run.current = null;
      prefetchRuns.splice(prefetchRuns.indexOf(run), 1);
    })();
    return ids;
  }
  /** Prefetch state of one investigation, while it is held. */
  const prefetchHoldOf = (id: number) => prefetchHolds.get(id) ?? null;

  app.post('/api/anomalies/bulk-investigate', wrap(async (req, res) => {
    const anomalyId = str(req.body?.anomalyId, 'anomalyId', 64);
    if (!UUID.test(anomalyId)) throw new HttpError(400, 'invalid anomaly id');
    const occurrenceId = typeof req.body?.occurrenceId === 'string' && UUID.test(req.body.occurrenceId) ? req.body.occurrenceId : undefined;
    const r = await resolveTargets([{ anomalyId, occurrenceId, line: 1 }], { samplesPerAnomaly: Math.min(Number(req.body?.limit ?? BULK_MAX), BULK_MAX) });
    const a = r.anomalies[0];
    if (a?.skipped) throw new HttpError(422, `Not queued: ${a.skipped}.`); // price on detail pages only
    if (a?.error) throw new HttpError(404, a.error);
    const skippedIds = recordNotWeb(r.notWeb);
    if (!r.items.length && skippedIds.length) return res.status(200).json({ anomalyId, occurrenceId: a?.occurrence_id, samples: 0, ids: [], not_web_retailer: skippedIds.length, note: 'Not queued: the samples have no screenshot, so they are recorded as "Not a Web Retailer" and not investigated.' });
    const ids = queueWithPrefetch(r.items, req.body?.force === true);
    res.status(202).json({ anomalyId, occurrenceId: a?.occurrence_id, samples: ids.length, ids, not_web_retailer: skippedIds.length, note: 'Queued; samples start as soon as the history prefetch of their retailer and attribute is done.' });
  }));

  // ---- Upload an anomaly file (CSV/TSV/JSON/text). Preview first, then queue. Read-only toward the Hub.
  const big = express.json({ limit: '7mb' });
  const readUpload = (req: Request) => {
    const filename = str(req.body?.filename, 'filename', 255), content = req.body?.content;
    if (typeof content !== 'string') throw new HttpError(400, 'content required');
    if (Buffer.byteLength(content) > MAX_UPLOAD_BYTES) throw new HttpError(413, 'file larger than 5 MB');
    try { return { filename, parsed: parseAnomalyFile(filename, content) }; } catch (e) { throw new HttpError(400, (e as Error).message); }
  };
  const uploadFilters = (b: any) => ({ attribute: typeof b?.filter_attribute === 'string' ? b.filter_attribute : undefined, page_type: typeof b?.filter_page_type === 'string' ? b.filter_page_type : undefined,
    review: ['any', 'reviewed', 'unreviewed'].includes(b?.filter_review) ? b.filter_review : undefined, retailer: typeof b?.filter_retailer === 'string' ? b.filter_retailer.slice(0, 100) : undefined });
  const uploadOpts = (b: any) => ({ samplesPerAnomaly: b?.samples_per_anomaly ? Math.max(1, Math.min(Number(b.samples_per_anomaly), 100)) : undefined, includeOutOfScope: b?.include_out_of_scope === true });

  app.post('/api/uploads/preview', big, wrap(async (req, res) => {
    const { parsed } = readUpload(req);
    const selected = filterTargets(parsed.targets, uploadFilters(req.body));
    const r = await resolveTargets(selected, uploadOpts(req.body));
    res.json({ format: parsed.format, rows: parsed.rows, warnings: parsed.warnings, file: summarizeTargets(parsed.targets), selected: new Set(selected.map((t) => t.anomalyId)).size,
      anomalies: r.anomalies, samples: r.items.length, not_web_retailer: r.notWeb.length, max_samples: MAX_UPLOAD_SAMPLES, max_anomalies: MAX_UPLOAD_ANOMALIES });
  }));
  app.post('/api/uploads', big, wrap(async (req, res) => {
    const uploadedBy = str(req.body?.uploaded_by, 'uploaded_by (your name)', 120);
    const { filename, parsed } = readUpload(req);
    const r = await resolveTargets(filterTargets(parsed.targets, uploadFilters(req.body)), uploadOpts(req.body));
    if (!r.items.length && !r.notWeb.length) throw new HttpError(422, 'nothing to investigate: no samples resolved (see the preview for reasons)');
    if (r.items.length > MAX_UPLOAD_SAMPLES) throw new HttpError(422, `${r.items.length} samples is over the limit of ${MAX_UPLOAD_SAMPLES}; set samples per anomaly or split the file`);
    const skipped = r.anomalies.filter((a) => a.skipped || a.error).map((a) => ({ anomalyId: a.anomalyId, reason: a.skipped ?? a.error }));
    const uploadId = Number(db.prepare('INSERT INTO uploads (filename, uploaded_by, anomalies, samples, skipped_json, warnings_json) VALUES (?,?,?,?,?,?)')
      .run(filename, uploadedBy, r.anomalies.length - skipped.length, r.items.length + r.notWeb.length, j(skipped), j(parsed.warnings)).lastInsertRowid);
    // Serial numbers: 1..N over every sample of this upload in file order, skipped non-web samples included.
    const serialOf = new Map<string, number>();
    [...r.items, ...r.notWeb].sort((x, y) => x.line - y.line || x.key.occurrenceId.localeCompare(y.key.occurrenceId) || x.key.evidenceIndex - y.key.evidenceIndex)
      .forEach((it, i) => serialOf.set(sampleKeyString(it.key), i + 1));
    const link = db.prepare('INSERT OR IGNORE INTO upload_items (upload_id, investigation_id, serial_no) VALUES (?,?,?)');
    const notWebIds = recordNotWeb(r.notWeb);
    r.notWeb.forEach((it, i) => link.run(uploadId, notWebIds[i]!, serialOf.get(sampleKeyString(it.key))!));
    // Link before the prefetch can release anything, so every queued sample already has its serial number.
    const ids = queueWithPrefetch(r.items, req.body?.force === true);
    r.items.forEach((it, i) => link.run(uploadId, ids[i]!, serialOf.get(sampleKeyString(it.key))!));
    log.info(`[upload] #${uploadId} ${filename}: ${ids.length} samples queued from ${r.anomalies.length - skipped.length} anomalies (${skipped.length} skipped; ${notWebIds.length} not-web-retailer samples recorded, not queued)`);
    res.status(202).json({ id: uploadId, samples: ids.length, not_web_retailer: notWebIds.length, skipped });
  }));
  // ---- Clear results (fresh validation). Requires {confirm: "CLEAR"}; keeps feedback and Hub-write audit by default.
  app.post('/api/data/clear', small, wrap((req, res) => {
    if (req.body?.confirm !== 'CLEAR') throw new HttpError(400, 'send {"confirm":"CLEAR"} to clear results');
    const uploadId = req.body?.upload_id === undefined || req.body?.upload_id === null || req.body?.upload_id === '' ? undefined : Number(req.body.upload_id);
    if (uploadId !== undefined && !Number.isInteger(uploadId)) throw new HttpError(400, 'upload_id must be an integer');
    try {
      const r = clearData(db, { uploadId, keepFeedback: req.body?.keep_feedback !== false });
      log.info(`[clear] ${uploadId !== undefined ? `upload #${uploadId}` : 'all'}: ${r.investigations} samples, ${r.uploads} uploads, ${r.feedback} feedback deleted; kept ${r.kept_with_feedback} with feedback, ${r.kept_hub_audit} with Hub writes`);
      res.json(r);
    } catch (e) { if (e instanceof ClearBlockedError) throw new HttpError(409, e.message); throw e; }
  }));
  app.get('/api/uploads', (_req, res) => {
    const rows = db.prepare(`SELECT u.*, COUNT(ui.investigation_id) AS linked,
      SUM(i.status IN ('COMPLETED','OUT_OF_SCOPE')) AS done, SUM(i.status = 'FAILED') AS failed, SUM(i.status IN ('QUEUED','RUNNING')) AS pending, SUM(i.status = 'NOT_WEB_RETAILER') AS not_web,
      SUM(i.classification = 'TRUE_ANOMALY') AS true_n, SUM(i.classification = 'FALSE_ANOMALY') AS false_n, SUM(i.classification = 'NEEDS_MANUAL_REVIEW') AS manual_n
      FROM uploads u LEFT JOIN upload_items ui ON ui.upload_id = u.id LEFT JOIN investigations i ON i.id = ui.investigation_id
      GROUP BY u.id ORDER BY u.id DESC LIMIT 50`).all() as any[];
    res.json(rows.map((r) => ({ ...r, skipped: parse(r.skipped_json) ?? [], warnings: parse(r.warnings_json) ?? [], skipped_json: undefined, warnings_json: undefined })));
  });

  // ---- Report: every sample matching the dashboard filters (not just the visible page), as CSV.
  app.get('/api/report.csv', wrap((req, res) => {
    const f = filters(req.query as Record<string, unknown>);
    const rows = db.prepare(`SELECT investigations.*, ${SERIAL_COLS},
      (SELECT u.filename FROM uploads u WHERE u.id = (SELECT MAX(upload_id) FROM upload_items ui WHERE ui.investigation_id = investigations.id)) AS upload_filename,
      (SELECT engineer_classification FROM feedback fb WHERE fb.investigation_id = investigations.id ORDER BY fb.id DESC LIMIT 1) AS engineer_classification,
      (SELECT status FROM hub_actions ha WHERE ha.investigation_id = investigations.id ORDER BY ha.id DESC LIMIT 1) AS hub_action_status
      FROM investigations ${f.sql}`).all(...f.args) as any[];
    // Newest upload first, file order inside an upload; samples not from an upload (picker) last.
    rows.sort((a, b) => (b.upload_id ?? -1) - (a.upload_id ?? -1) || (a.serial_no ?? 0) - (b.serial_no ?? 0) || a.id - b.id);
    const csv = reportCsv(rows);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="investigation-report-${typeof req.query.upload_id === 'string' && /^\d+$/.test(req.query.upload_id) ? `upload-${req.query.upload_id}-` : ''}${stamp}.csv"`);
    res.setHeader('cache-control', 'no-store');
    res.send(csv);
  }));

  app.get('/api/investigations', wrap(async (req, res) => {
    const f = filters(req.query as Record<string, unknown>);
    const limit = Math.min(Number(req.query.limit ?? 100), 500), offset = Number(req.query.offset ?? 0);
    const rows = db.prepare(`SELECT id, ${SERIAL_COLS}, sample_key, anomaly_id, occurrence_id, evidence_index, status, attempts, last_error, retailer, country, attribute, issue_type, product_no, product_name, detected_at, current_value,
      classification, root_cause, confidence, confidence_score, rule_id, hub_review_status, vision_provider, updated_at, ai_reason_status, screenshot_evidence, screenshot_status, dom_status, dom_value, dom_path,
      COALESCE(ai_reason, json_extract(outcome_json, '$.context.evidence.reasoning')) AS ai_reason, COALESCE(explanation, json_extract(outcome_json, '$.decision.reason')) AS explanation,
      (SELECT engineer_classification FROM feedback f WHERE f.investigation_id = investigations.id ORDER BY f.id DESC LIMIT 1) AS engineer_classification
      FROM investigations ${f.sql} ORDER BY (upload_id IS NULL), upload_id DESC, serial_no, id DESC LIMIT ? OFFSET ?`).all(...f.args, limit, offset);
    const total = (db.prepare(`SELECT COUNT(*) n FROM investigations ${f.sql}`).get(...f.args) as any).n;
    res.json({ total, items: rows });
  }));

  // Spec names these /api/anomalies/:id/*; the id is the investigation (sample) id. Both prefixes are served.
  const r = express.Router();
  r.get('/:id', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    const { outcome_json, ...rest } = row;
    const o = parse(outcome_json);
    const action = db.prepare('SELECT * FROM hub_actions WHERE investigation_id = ? ORDER BY id DESC LIMIT 1').get(row.id) ?? null;
    const re = o?.reinvestigation ?? null;
    const serial = db.prepare('SELECT upload_id, serial_no FROM upload_items WHERE investigation_id = ? ORDER BY upload_id DESC LIMIT 1').get(row.id) as { upload_id: number; serial_no: number | null } | undefined;
    res.json({ ...rest, serial_no: serial?.serial_no ?? null, upload_id: serial?.upload_id ?? null, skipped: o?.skipped ? { reason: o.skipped.reason, channel: o.skipped.channel } : null, prefetch_hold: rest.status === 'QUEUED' ? prefetchHoldOf(row.id) : null, context: o?.context ?? null, product: o?.product ?? null, decision: o?.decision ?? null, anomaly_date: o?.anomaly_date ?? null, stage: o?.stage ?? 1,
      jsonld: o?.jsonld ?? null, recommended_value: recommendedValue(o), reason_check: o?.reason_check ?? null, reinvestigation: re ? { ...re, page_B: re.page_B, page_C: re.page_C } : null,
      hub_action: action, hub_action_mode: mode(), latest_feedback: latestFeedback(row.id) ?? null });
  }));
  // The structured comparison record: extracted value vs screenshot value for the same (anomaly-date) crawl.
  r.get('/:id/comparison', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    const d = parse(row.outcome_json)?.decision;
    if (!d?.comparison) return res.json(null);  // results stored before compare-v3 have no comparison record
    res.json({ ...d.comparison, root_cause: d.root_cause, confidence_score: d.confidence_score, confidence: d.confidence, rule_id: d.rule_id, eligibility: d.eligibility, pipeline_version: row.pipeline_version });
  }));
  r.get('/:id/history', wrap((req, res) => {
    const o = parse(getInv(String(req.params.id)).outcome_json);
    res.json(o?.history ?? null);
  }));
  r.get('/:id/screenshots', wrap((req, res) => {
    const row = getInv(String(req.params.id));
    const s = parse(row.outcome_json)?.screenshots;
    if (!s) return res.json(null);
    res.json({ ...s, shots: s.shots.map((x: any) => ({ ...x, crop_file: undefined, crop_files: undefined, crop_url: x.crop_file ? `/api/investigations/${row.id}/screenshots/${x.role}/crop` : null, finding: s.vision.shots.find((v: any) => v.role === x.role) ?? null })) });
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
      engineer_classification, engineer_root_cause, agrees, reason, screenshot_refs_json, historical_evidence_json, engineer, ai_confidence_score, hub_action_status, evidence_path) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      row.id, row.anomaly_id, row.sample_key, row.retailer, row.attribute, row.classification, row.root_cause, row.confidence, row.rule_id, row.pipeline_version,
      ec, erc, agrees ? 1 : 0, reason, j(shots), j(hist), engineer, row.confidence_score ?? null,
      (db.prepare('SELECT status FROM hub_actions WHERE investigation_id = ? ORDER BY id DESC LIMIT 1').get(row.id) as any)?.status ?? null,
      parse(row.outcome_json)?.decision?.evidence_path ?? null);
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
    if (row.status === NOT_WEB_RETAILER) throw new HttpError(409, 'not a web retailer: this sample has no screenshot, so it is not investigated');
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
  // ---- Anomaly Hub actions (review-signal writes; mode-gated, audited)
  const mode = () => deps.actionMode ?? actionMode();
  const actionCols = `a.*, i.retailer, i.attribute, i.product_no, i.classification, i.root_cause`;
  app.get('/api/hub-actions', wrap((req, res) => {
    const st = typeof req.query.status === 'string' && /^[A-Z_]+$/.test(req.query.status) ? req.query.status : null;
    res.json({ mode: mode(), writer_configured: !!deps.writer?.configured,
      items: db.prepare(`SELECT ${actionCols} FROM hub_actions a JOIN investigations i ON i.id = a.investigation_id ${st ? 'WHERE a.status = ?' : ''} ORDER BY a.id DESC LIMIT 500`).all(...(st ? [st] : [])) });
  }));
  app.get('/api/hub-actions/:id/events', wrap((req, res) => res.json(db.prepare('SELECT * FROM hub_action_events WHERE action_id = ? ORDER BY id').all(Number(req.params.id)))));
  app.post('/api/hub-actions/:id/approve', wrap((req, res) => {
    if (!deps.writer?.configured && mode() !== 'SHADOW') throw new HttpError(409, 'Hub writes are not configured (HUB_SESSION_TOKEN missing).');
    try { approveAction(db, Number(req.params.id), str(req.body?.engineer, 'engineer', 120), mode()); } catch (e: any) { throw new HttpError(e.status ?? 400, e.message); }
    res.json(db.prepare('SELECT * FROM hub_actions WHERE id = ?').get(Number(req.params.id)));
  }));
  app.post('/api/hub-actions/:id/reject', wrap((req, res) => {
    try { rejectAction(db, Number(req.params.id), str(req.body?.engineer, 'engineer', 120), str(req.body?.note, 'note', 500)); } catch (e: any) { throw new HttpError(e.status ?? 400, e.message); }
    res.json(db.prepare('SELECT * FROM hub_actions WHERE id = ?').get(Number(req.params.id)));
  }));

  app.get('/api/dashboard/summary', wrap((req, res) => {
    const f = filters(req.query as Record<string, unknown>);
    const act = (st: string[]) => (db.prepare(`SELECT COUNT(*) n FROM hub_actions WHERE status IN (${st.map(() => '?').join(',')}) AND investigation_id IN (SELECT id FROM investigations ${f.sql})`).get(...st, ...f.args) as any).n as number;
    const one = (extra: string, args: unknown[] = []) => (db.prepare(`SELECT COUNT(*) n FROM investigations ${f.sql ? f.sql + ' AND ' : 'WHERE '} ${extra}`).get(...f.args, ...(args as any[])) as any).n as number;
    const fbRows = db.prepare(`SELECT fb.ai_classification, fb.engineer_classification FROM feedback fb JOIN (SELECT investigation_id, MAX(id) mid FROM feedback GROUP BY investigation_id) l ON l.mid = fb.id
      JOIN investigations ON investigations.id = fb.investigation_id ${f.sql}`).all(...f.args) as any[];
    const hubRows = db.prepare(`SELECT classification, hub_review_status FROM investigations ${f.sql ? f.sql + ' AND ' : 'WHERE '} status='COMPLETED' AND hub_review_status IS NOT NULL`).all(...f.args) as any[];
    const hubComparable = hubRows.filter((r) => hubReviewToClass(r.hub_review_status) && r.classification !== 'NEEDS_MANUAL_REVIEW');
    const byRoot = db.prepare(`SELECT root_cause, COUNT(*) n FROM investigations ${f.sql ? f.sql + ' AND ' : 'WHERE '} root_cause IS NOT NULL GROUP BY root_cause ORDER BY n DESC`).all(...f.args);
    res.json({
      processed: one(`status IN ('COMPLETED','OUT_OF_SCOPE')`),
      true_anomalies: one(`status = 'COMPLETED' AND classification = 'TRUE_ANOMALY'`),
      false_anomalies: one(`status = 'COMPLETED' AND classification = 'FALSE_ANOMALY'`),
      needs_manual_review: one(`status = 'COMPLETED' AND classification = 'NEEDS_MANUAL_REVIEW'`),
      website_loading_issues: one(`status = 'COMPLETED' AND root_cause IN ('WEBSITE_LOADING_ISSUE','LAZY_LOADING_ISSUE')`),
      pending: one(`status IN ('QUEUED','RUNNING')`),
      waiting_for_history: prefetchHolds.size,
      not_web_retailer: one(`status = '${NOT_WEB_RETAILER}'`),
      prefetch: prefetchRuns.map((r) => ({ ...r })),
      failed: one(`status = 'FAILED'`),
      out_of_scope: one(`status = 'OUT_OF_SCOPE'`),
      by_root_cause: byRoot,
      auto_eligible: one(`status = 'COMPLETED' AND eligibility = 'AUTO'`),
      approval_eligible: one(`status = 'COMPLETED' AND eligibility = 'APPROVAL'`),
      resolved_in_stage2: one(`status = 'COMPLETED' AND stage = 2 AND classification <> 'NEEDS_MANUAL_REVIEW'`),
      hub_actions: { mode: mode(), recommended: act(['RECOMMENDED']), pending_approval: act(['PENDING_APPROVAL']), queued: act(['QUEUED', 'SUBMITTING']), confirmed: act(['CONFIRMED']), failed: act(['FAILED']), skipped: act(['SKIPPED']), awaiting_retry: (db.prepare(`SELECT COUNT(*) n FROM hub_actions WHERE status='QUEUED' AND attempts > 0`).get() as any).n },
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
    res.json({ ...accuracyReport(fb, completed), recent: fb.slice(0, 50).map((x) => ({ ...x, serial_no: (db.prepare('SELECT serial_no FROM upload_items WHERE investigation_id = ? ORDER BY upload_id DESC LIMIT 1').get((x as any).investigation_id) as any)?.serial_no ?? null, screenshot_refs_json: undefined, historical_evidence_json: undefined })) });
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

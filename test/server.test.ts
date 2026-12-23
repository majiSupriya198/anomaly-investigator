import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

vi.mock('../src/integrations/gcs.js', async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    fetchDocsJson: async (docsUrl: string) => ({ status: 200, raw: null, docs: {
      docsUrl, productNo: '2981332', extractProductNo: '2981332', productUrl: 'https://www.mediamarkt.de/p/2981332.html', name: 'Test TV', country: 'DE',
      gatherTimestamp: '2026-11-21T06:00:00.000Z', extractTimestamp: '2026-11-21T06:00:00.000Z', extract: { price: '795€' }, parsed: {} } }),
    // Tests that need a downloadable screenshot set globalThis.__serveImages = true.
    fetchImage: async () => (globalThis as any).__serveImages
      ? { status: 200, data: await (await import('sharp')).default({ create: { width: 20, height: 20, channels: 3, background: '#ffffff' } }).jpeg().toBuffer() }
      : { status: 404 },
    fetchArchiveHtml: async () => ({ status: 404, html: null }),
  };
});

const { openDb } = await import('../src/server/db.js');
const { createApp } = await import('../src/server/app.js');
const { Worker, enqueue } = await import('../src/server/queue.js');
const { StaticHistorySource } = await import('../src/agents/historySource.js');
const { MockVisionProvider } = await import('../src/integrations/vision.js');
const { accuracyReport } = await import('../src/server/accuracy.js');

const A = '00000000-0000-0000-0000-000000000001', O = '00000000-0000-0000-0000-0000000000aa';
const shot = 'https://storage.googleapis.com/ef-prod-gather-v2/storage/Media-Markt-DE/pages/2026/11/21/detail/' + 'a'.repeat(40) + '.jpg';
const hub = {
  getAnomaly: async (id: string) => ({ id, retailer: 'Media-Markt-DE', attribute: '`extract`.price', page_type: 'detail', issue_type: 'non-null-issues', verdict: 'TRUE_ANOMALY', review_status: null, first_seen_at: '2026-11-21T07:00:00', last_seen_at: '2026-12-01T07:00:00', occurrence_count: 1 }),
  getOccurrences: async () => [{ id: O, anomaly_id: A, occurred_at: '2026-11-21T08:00:00', verdict: null, evidence_with_reasoning: JSON.stringify([{ url: shot, attribute_value: '795€' }, { url: shot, attribute_value: '795€' }]) }],
  listAnomalies: async () => ({ items: [], total: 0 }),
};
const day = (d: string, price: string | null) => ({ id: `x/${d}`, ts: `${d}T06:00:00.000Z`, extract_price: price, parsed_price: null, out_of_stock: null, is_imputed: false, duplicate: false,
  url: 'https://www.mediamarkt.de/p/2981332.html', screenshot_url: null, product_no: '2981332', store_no: null, variant: null, inserted_at: `${d}T07:00:00.000Z` });
const rows = [...['2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'].map((d) => day(d, '1.125,00 €')), day('2026-11-21', '795€')];
const silent = { info() {}, warn() {}, error() {} } as any;

function setup() {
  const db = openDb(':memory:');
  const history = new StaticHistorySource({ '2981332': rows });
  const deps = { hub, history, vision: new MockVisionProvider(), today: '2026-12-04', cropDir: () => '/tmp/ai-test-crops', gcs: false };
  const worker = new Worker(db, deps as any, 2, silent);
  const app = createApp({ db, hub: hub as any, history, today: () => '2026-12-04', log: silent });
  return { db, app, worker };
}
async function drain(worker: any) { for (let i = 0; i < 50; i++) { worker.tick(); await new Promise((r) => setTimeout(r, 20)); if (!worker.busy) { worker.tick(); if (!worker.busy) return; } } }

describe('queue', () => {
  it('is idempotent per sample + pipeline version', () => {
    const { db } = setup();
    const k = { anomalyId: A, occurrenceId: O, evidenceIndex: 0 };
    expect(enqueue(db, k).created).toBe(true);
    expect(enqueue(db, k)).toMatchObject({ created: false, requeued: false });
    expect((db.prepare('SELECT COUNT(*) n FROM investigations').get() as any).n).toBe(1);
  });

  it('runs the pipeline, stores every agent result, and never decides without screenshot evidence', async () => {
    const { db, app, worker } = setup();
    const r = await request(app).post('/api/anomalies/investigate').send({ anomalyId: A, occurrenceId: O, evidenceIndex: 0 });
    expect(r.status).toBe(202);
    await drain(worker);
    const inv = await request(app).get(`/api/anomalies/${r.body.id}`);
    expect(inv.body.status).toBe('COMPLETED');
    expect(inv.body.product_no).toBe('2981332');
    expect(inv.body.detected_at).toBe('2026-11-21T06:00:00.000Z');
    expect(inv.body.classification).toBe('NEEDS_MANUAL_REVIEW'); // no vision, archive unavailable → no page evidence
    expect(inv.body.confidence).toBe('LOW');
    const ar = await request(app).get(`/api/investigations/${r.body.id}/agent-results`);
    expect(ar.body.results.map((x: any) => x.agent)).toEqual(['anomaly_investigation', 'historical_data', 'screenshot_comparison', 'product_identification', 'jsonld_check', 'root_cause', 'reinvestigation', 'product_identification_stage2', 'root_cause_stage2']);
    expect(inv.body.stage).toBe(2);
    expect(inv.body.reinvestigation.steps.length).toBeGreaterThan(0);
    const h = await request(app).get(`/api/investigations/${r.body.id}/history`);
    expect(h.body.stats.last_success_before_anchor.value).toBe(1125);
    expect(h.body.stats.first_failure_at_or_after.ts.slice(0, 10)).toBe('2026-11-21');
    void db;
  });

  it('does not call the vision model when the anomaly-date screenshot cannot be downloaded', async () => {
    let calls = 0;
    const vision = { name: 'fake', async compare() { calls++; throw new Error('should not be called'); } };
    const db = openDb(':memory:');
    const history = new StaticHistorySource({ '2981332': [day('2026-11-20', '795€'), day('2026-11-21', '795€')] });
    const worker = new Worker(db, { hub, history, vision, today: '2026-12-04', cropDir: () => '/tmp/ai-test-crops', gcs: false } as any, 2, silent);
    const app = createApp({ db, hub: hub as any, history, today: () => '2026-12-04', log: silent });
    const r = await request(app).post('/api/anomalies/investigate').send({ anomalyId: A, occurrenceId: O, evidenceIndex: 0 });
    await drain(worker);
    expect(calls).toBe(0);
    const d = await request(app).get(`/api/investigations/${r.body.id}`);
    expect(d.body.status).toBe('COMPLETED');
    const agents = await request(app).get(`/api/investigations/${r.body.id}/agent-results`);
    expect(JSON.stringify(agents.body)).toContain('could not be downloaded (HTTP 404)');
    expect(JSON.stringify(d.body)).toContain('anomaly-date screenshot could not be downloaded');
  });

  it('sends the anomaly-date screenshot (not the first failure) to vision and compares it with that crawl\'s value', async () => {
    // Failure streak starts on 11-18 (first-failure screenshot), but the Hub sample is the 11-21 crawl.
    const ffShot = 'https://storage.googleapis.com/ef-prod-gather-v2/storage/Media-Markt-DE/pages/2026/11/18/detail/' + 'f'.repeat(40) + '.jpg';
    const streak = [...['2026-11-15', '2026-11-16', '2026-11-17'].map((d) => day(d, '1.125,00 €')), { ...day('2026-11-18', '795€'), screenshot_url: ffShot }, day('2026-11-19', '795€'), day('2026-11-20', '795€'), day('2026-11-21', '795€')];
    const requests: any[] = [];
    const vision = { name: 'fake', async compare(req: any) {
      requests.push(req);
      const f = (role: string) => ({ role, available: true, product_identity: 'MATCH', visible_product_name: 'Test TV', visible_product_number: '2981332', page_loading_status: 'FULLY_LOADED', website_error: 'NONE',
        overlay_hides_attribute: false, attribute_visibility: 'VISIBLE', visible_attribute_value: '795,- €', attribute_location: 'buy box', attribute_bbox: null, value_state: 'DISPLAYED', absence_evidence: null,
        availability_shown: 'IN_STOCK', out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: [], observations: '' });
      return { shots: req.shots.map((x: any) => f(x.role)), layout_changed: false, legitimate_value_change: null, same_product_across_shots: 'YES', screenshot_comparison_summary: '', model_confidence: 'HIGH', verdict: 'CONCLUSIVE' };
    } };
    const db = openDb(':memory:');
    const history = new StaticHistorySource({ '2981332': streak });
    const worker = new Worker(db, { hub, history, vision, today: '2026-12-04', cropDir: () => '/tmp/ai-test-crops', gcs: false } as any, 2, silent);
    const app = createApp({ db, hub: hub as any, history, today: () => '2026-12-04', log: silent });
    (globalThis as any).__serveImages = true;
    const r = await request(app).post('/api/anomalies/investigate').send({ anomalyId: A, occurrenceId: O, evidenceIndex: 0 });
    try { await drain(worker); } finally { (globalThis as any).__serveImages = false; }
    expect(requests.length).toBe(1);
    expect(requests[0].shots[0]).toMatchObject({ role: 'anomaly_date', url: shot });
    expect(requests[0].shots.map((x: any) => x.url)).not.toContain(ffShot);
    expect(requests[0].shots.every((x: any) => x.extractedValue === undefined)).toBe(true);   // blind read
    const h = await request(app).get(`/api/investigations/${r.body.id}/history`);
    expect(h.body.screenshots.B.ts.slice(0, 10)).toBe('2026-11-18');   // first failure stays in history, for context
    const c = await request(app).get(`/api/anomalies/${r.body.id}/comparison`);
    expect(c.body).toMatchObject({ screenshot_url: shot, extracted_source: 'dbx_same_crawl', extracted_value: '795€', result: 'MATCH', final_classification: 'FALSE_ANOMALY' });
    expect(c.body.extracted_ts.slice(0, 10)).toBe('2026-11-21');
  });

  it('resumes interrupted jobs on start', () => {
    const { db, worker } = setup();
    const { id } = enqueue(db, { anomalyId: A, occurrenceId: O, evidenceIndex: 1 });
    db.prepare(`UPDATE investigations SET status='RUNNING' WHERE id=?`).run(id);
    worker.start(60_000); worker.stop();
    expect((db.prepare('SELECT status FROM investigations WHERE id=?').get(id) as any).status).not.toBe('RUNNING');
  });
});

describe('feedback', () => {
  let ctx: ReturnType<typeof setup>, id: number;
  beforeEach(async () => {
    ctx = setup();
    id = (await request(ctx.app).post('/api/investigations').send({ anomalyId: A, occurrenceId: O, evidenceIndex: 0 })).body.id;
    await drain(ctx.worker);
  });

  it('requires a reason when the engineer disagrees', async () => {
    const r = await request(ctx.app).post(`/api/investigations/${id}/feedback`).send({ engineer: 'eng1', engineer_classification: 'TRUE_ANOMALY' });
    expect(r.status).toBe(400);
  });

  it('records the full feedback row and feeds the accuracy report', async () => {
    const r = await request(ctx.app).post(`/api/investigations/${id}/feedback`).send({ engineer: 'eng1', engineer_classification: 'TRUE_ANOMALY', engineer_root_cause: 'INCORRECT_EXTRACTION',
      reason: 'Loyalty points (+795) extracted as price.', rule_proposal: 'Ignore myMediaMarkt-Punkte values', rule_target: 'VISION_PROMPT' });
    expect(r.status).toBe(201);
    const fb = ctx.db.prepare('SELECT * FROM feedback WHERE id=?').get(r.body.id) as any;
    expect(fb).toMatchObject({ ai_classification: 'NEEDS_MANUAL_REVIEW', engineer_classification: 'TRUE_ANOMALY', agrees: 0, retailer: 'Media-Markt-DE', attribute: 'extract.price' });
    expect(JSON.parse(fb.historical_evidence_json).baseline).toBe(1125);
    const acc = await request(ctx.app).get('/api/dashboard/accuracy');
    expect(acc.body.reviewed).toBe(1);
    expect(acc.body.agreement_pct).toBeNull();       // AI abstained (manual review) → not counted as agree/disagree
    expect(acc.body.abstained_reviewed).toBe(1);
    expect(acc.body.root_causes_missed[0]).toEqual({ root_cause: 'INCORRECT_EXTRACTION', count: 1 });
  });

  it('does not let a proposer approve their own rule change', async () => {
    const r = await request(ctx.app).post(`/api/investigations/${id}/feedback`).send({ engineer: 'eng1', engineer_classification: 'NEEDS_MANUAL_REVIEW', rule_proposal: 'x' });
    const pid = r.body.rule_proposal_id;
    expect((await request(ctx.app).post(`/api/rule-proposals/${pid}/review`).send({ status: 'APPROVED', reviewer: 'eng1' })).status).toBe(409);
    expect((await request(ctx.app).post(`/api/rule-proposals/${pid}/review`).send({ status: 'APPROVED', reviewer: 'eng2' })).status).toBe(200);
  });
});

describe('api guards', () => {
  it('rejects malformed sample keys and non-numeric ids', async () => {
    const { app } = setup();
    expect((await request(app).post('/api/anomalies/investigate').send({ anomalyId: 'x', occurrenceId: O, evidenceIndex: 0 })).status).toBe(400);
    expect((await request(app).get('/api/anomalies/abc')).status).toBe(404);
  });
});

describe('accuracyReport', () => {
  it('computes precision per class and manual-review rate', () => {
    const fb = [
      { retailer: 'R', attribute: 'p', ai_classification: 'TRUE_ANOMALY', ai_root_cause: 'INCORRECT_EXTRACTION', engineer_classification: 'TRUE_ANOMALY', engineer_root_cause: 'INCORRECT_EXTRACTION' },
      { retailer: 'R', attribute: 'p', ai_classification: 'TRUE_ANOMALY', ai_root_cause: 'EXTRACTION_FAILURE', engineer_classification: 'FALSE_ANOMALY', engineer_root_cause: 'VALUE_MISSING' },
      { retailer: 'R', attribute: 'p', ai_classification: 'FALSE_ANOMALY', ai_root_cause: 'VALUE_MISSING', engineer_classification: 'FALSE_ANOMALY', engineer_root_cause: null },
    ];
    const r = accuracyReport(fb, [{ classification: 'TRUE_ANOMALY' }, { classification: 'NEEDS_MANUAL_REVIEW' }, { classification: 'FALSE_ANOMALY' }, { classification: 'NEEDS_MANUAL_REVIEW' }]);
    expect(r.true_precision_pct).toBe(50);
    expect(r.false_precision_pct).toBe(100);
    expect(r.manual_review_rate_pct).toBe(50);
    expect(r.most_common_incorrect).toEqual([{ pair: 'TRUE_ANOMALY → FALSE_ANOMALY', count: 1 }]);
  });
});

describe('reruns and failures', () => {
  it('keeps agent results of each run separate', async () => {
    const { app, worker } = setup();
    const id = (await request(app).post('/api/investigations').send({ anomalyId: A, occurrenceId: O, evidenceIndex: 0 })).body.id;
    await drain(worker);
    await request(app).post(`/api/investigations/${id}/rerun`);
    await drain(worker);
    const ar = await request(app).get(`/api/investigations/${id}/agent-results`);
    expect(ar.body.run).toBe(2);
    expect(ar.body.results).toHaveLength(9); // stage 1 + second stage
  });

  it('fails fast on auth errors instead of retrying', async () => {
    const db = openDb(':memory:');
    const failing = { prefetch: async () => {}, rows: async () => { throw new Error('Received a response with a bad HTTP status code: 403'); } };
    const worker = new Worker(db, { hub, history: failing, vision: new MockVisionProvider(), today: '2026-12-04', cropDir: () => '/tmp/ai-test-crops', gcs: false } as any, 1, silent);
    const { id } = enqueue(db, { anomalyId: A, occurrenceId: O, evidenceIndex: 0 });
    await drain(worker);
    const row = db.prepare('SELECT status, attempts, last_error FROM investigations WHERE id=?').get(id) as any;
    expect(row.status).toBe('FAILED');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toMatch(/403/);
  });
});

describe('anomaly file upload', () => {
  const DESC = '00000000-0000-0000-0000-00000000000d', MISSING = '00000000-0000-0000-0000-0000000000ff';
  const hub2 = {
    ...hub,
    getAnomaly: async (id: string) => {
      if (id === MISSING) throw new Error('Hub GET /anomalies/x → HTTP 404');
      return { ...(await hub.getAnomaly(id)), retailer: id === A ? 'Media-Markt-DE' : 'Amazon-US', attribute: id === DESC ? 'extract.imageUrl' : '`extract`.price' };
    },
  };
  const mk = () => {
    const db = openDb(':memory:');
    const history = new StaticHistorySource({});
    return { db, app: createApp({ db, hub: hub2 as any, history, today: () => '2026-12-06', log: silent }) };
  };
  const file = `anomaly_id,note\n${A},mm\nhttps://anomaly-hub.ef.uk.com/anomalies?anomaly=${DESC},desc\n${MISSING},gone\n`;

  it('previews: resolves samples, skips unsupported attributes (imageUrl) and reports missing anomalies, writes nothing', async () => {
    const { app, db } = mk();
    const r = await request(app).post('/api/uploads/preview').send({ filename: 'a.csv', content: file });
    expect(r.status).toBe(200);
    expect(r.body.samples).toBe(2);
    const by = Object.fromEntries(r.body.anomalies.map((a: any) => [a.anomalyId, a]));
    expect(by[A]).toMatchObject({ retailer: 'Media-Markt-DE', samples_planned: 2, in_scope: true });
    expect(by[DESC].skipped).toMatch(/is not supported/);
    expect(by[MISSING].error).toBe('not found in Anomaly Hub');
    expect((db.prepare('SELECT COUNT(*) n FROM investigations').get() as any).n).toBe(0);
  });

  it('accepts upload bodies larger than the general 200 KB limit', async () => {
    const { app } = mk();
    const padded = file + '#'.repeat(300_000) + '\n';
    const r = await request(app).post('/api/uploads/preview').send({ filename: 'a.csv', content: padded });
    expect(r.status).toBe(200);
  });

  it('queues the upload, links its samples and honours samples_per_anomaly', async () => {
    const { app } = mk();
    expect((await request(app).post('/api/uploads').send({ filename: 'a.csv', content: file })).status).toBe(400); // name required
    const r = await request(app).post('/api/uploads').send({ filename: 'a.csv', content: file, uploaded_by: 'eng1', samples_per_anomaly: 1 });
    expect(r.status).toBe(202);
    expect(r.body.samples).toBe(1);
    expect(r.body.skipped).toHaveLength(2);
    const ups = await request(app).get('/api/uploads');
    expect(ups.body[0]).toMatchObject({ filename: 'a.csv', uploaded_by: 'eng1', linked: 1 });
    const list = await request(app).get(`/api/investigations?upload_id=${r.body.id}`);
    expect(list.body.total).toBe(1);
  });

  it('releases each retailer/attribute group as soon as its own prefetch is done, and reports progress', async () => {
    const db = openDb(':memory:');
    const B2 = '00000000-0000-0000-0000-0000000000b2';
    let unblock: () => void = () => {};
    const history = Object.assign(new StaticHistorySource({}), {
      prefetch: (retailer: string) => (retailer === 'Amazon-US' ? new Promise<void>((r) => { unblock = r; }) : Promise.resolve()),
    });
    const app = createApp({ db, hub: hub2 as any, history: history as any, today: () => '2026-12-06', log: silent });
    const r = await request(app).post('/api/uploads').send({ filename: 'b.csv', content: `anomaly_id\n${A}\n${B2}\n`, uploaded_by: 'eng1', samples_per_anomaly: 1 });
    expect(r.status).toBe(202);
    const ready = (id: number) => (db.prepare('SELECT next_run_at FROM investigations WHERE id=?').get(id) as any).next_run_at <= new Date().toISOString();
    const [mm, us] = r.body.ids ?? (db.prepare('SELECT id FROM investigations ORDER BY id').all() as any[]).map((x) => x.id);
    await vi.waitFor(() => expect(ready(mm)).toBe(true));
    expect(ready(us)).toBe(false); // Amazon-US scan still running
    const sum = (await request(app).get('/api/dashboard/summary')).body;
    expect(sum.waiting_for_history).toBe(1);
    expect(sum.prefetch[0]).toMatchObject({ groups: 2, done: 1, current: expect.stringContaining('Amazon-US') });
    expect((await request(app).get(`/api/investigations/${us}`)).body.prefetch_hold).toMatchObject({ position: 2, groups: 2 });
    unblock();
    await vi.waitFor(() => expect(ready(us)).toBe(true));
    expect((await request(app).get('/api/dashboard/summary')).body.prefetch).toHaveLength(0);
  });

  it('bulk works for any retailer but refuses unsupported attributes (imageUrl)', async () => {
    const { app } = mk();
    const B2 = '00000000-0000-0000-0000-0000000000b2';
    expect((await request(app).post('/api/anomalies/bulk-investigate').send({ anomalyId: B2 })).status).toBe(202);
    expect((await request(app).post('/api/anomalies/bulk-investigate').send({ anomalyId: DESC })).status).toBe(422);
  });
});

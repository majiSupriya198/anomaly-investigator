// Upload-to-report workflow: non-web retailer samples, serial numbers across clears, review-queue fields, CSV report.
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';

vi.mock('../src/integrations/gcs.js', async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    fetchDocsJson: async (docsUrl: string) => ({ status: 200, raw: null, docs: { docsUrl, productNo: '2981332', productUrl: 'https://www.mediamarkt.de/p/2981332.html', name: 'Test TV', country: 'DE',
      gatherTimestamp: '2026-11-21T06:00:00.000Z', extractTimestamp: '2026-11-21T06:00:00.000Z', extract: { price: '795€' }, parsed: {} } }),
    fetchImage: async () => ({ status: 404 }),
    fetchArchiveHtml: async () => ({ status: 404, html: null }),
  };
});

const { openDb } = await import('../src/server/db.js');
const { createApp } = await import('../src/server/app.js');
const { Worker } = await import('../src/server/queue.js');
const { StaticHistorySource } = await import('../src/agents/historySource.js');
const { MockVisionProvider } = await import('../src/integrations/vision.js');
const { retailerChannel } = await import('../src/core/config/retailers.js');
const { csvCell } = await import('../src/server/report.js');

const shot = 'https://storage.googleapis.com/ef-prod-gather-v2/storage/X/pages/2026/11/21/detail/' + 'a'.repeat(40) + '.jpg';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
// One anomaly per retailer channel. Web: 2 samples with screenshots. APP: one sample without, one with a screenshot.
// 3P and API: samples without screenshots (the evidence url holds a product number, as in Anomaly Hub).
const ANOM: Record<string, { retailer: string; issue_type: string; ev: object[] }> = {
  [id(1)]: { retailer: 'Media-Markt-DE', issue_type: 'non-null-issues', ev: [{ url: shot, attribute_value: '795€' }, { url: shot, attribute_value: '799€' }] },
  [id(2)]: { retailer: 'Tesco-APP-UK', issue_type: 'null-issues', ev: [{ url: 'B08LNRTZCV', detected_via: 'none', attribute_value: null }, { url: shot, attribute_value: '2.50' }] },
  [id(3)]: { retailer: 'Amazon-3P-US', issue_type: 'non-null-issues', ev: [{ url: '', attribute_value: '=HYPERLINK("x")' }] },
  [id(5)]: { retailer: 'Albertsons-US', issue_type: 'null-issues', ev: [{ url: '108100452', detected_via: 'none', attribute_value: null }, { url: '970107876', detected_via: 'none', attribute_value: null }] },
  [id(4)]: { retailer: 'Walmart-API-US', issue_type: 'null-issues', ev: [{ url: 'B0D818DFSP', attribute_value: null }, { gather_archive_url: 'https://x/a.html', attribute_value: null }] },
};
const occ = (a: string) => `${a.slice(0, -2)}aa`;
const hub = {
  getAnomaly: async (a: string) => ({ id: a, retailer: ANOM[a]!.retailer, attribute: '`extract`.price', page_type: 'detail', issue_type: ANOM[a]!.issue_type, verdict: 'TRUE_ANOMALY', review_status: null }),
  getOccurrences: async (a: string) => [{ id: occ(a), anomaly_id: a, occurred_at: '2026-11-21T08:00:00', verdict: null, evidence_with_reasoning: JSON.stringify(ANOM[a]!.ev) }],
  listAnomalies: async () => ({ items: [], total: 0 }),
};
const silent = { info() {}, warn() {}, error() {} } as any;
const file = `anomaly_id\n${id(3)}\n${id(1)}\n${id(4)}\n${id(2)}\n`; // file order differs from anomaly id order on purpose

function setup() {
  const db = openDb(':memory:');
  const history = new StaticHistorySource({});
  const worker = new Worker(db, { hub, history, vision: new MockVisionProvider(), today: '2026-12-04', cropDir: () => '/tmp/ai-test-crops', gcs: false } as any, 2, silent);
  const app = createApp({ db, hub: hub as any, history, today: () => '2026-12-04', log: silent });
  return { db, app, worker };
}
const upload = (app: any) => request(app).post('/api/uploads').send({ filename: 'mixed.csv', content: file, uploaded_by: 'eng1', filter_attribute: 'all' });
const rowsOf = (db: any) => db.prepare(`SELECT i.id, i.status, i.retailer, i.attribute, i.issue_type, i.product_no, ui.serial_no, i.sample_key FROM investigations i
  JOIN upload_items ui ON ui.investigation_id = i.id WHERE ui.upload_id = (SELECT MAX(id) FROM uploads) ORDER BY ui.serial_no`).all() as any[];
async function drain(worker: any) { for (let i = 0; i < 80; i++) { worker.tick(); await new Promise((r) => setTimeout(r, 20)); if (!worker.busy) { worker.tick(); if (!worker.busy) return; } } }
const csvRows = (text: string) => text.replace(/^\uFEFF/, '').trim().split('\r\n').map((l) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g)!.slice(0, -1).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')));

describe('retailer channel', () => {
  it('reads APP / 3P / API from name tokens only', () => {
    expect(retailerChannel('Tesco-APP-UK')).toBe('APP');
    expect(retailerChannel('Amazon-3P-US')).toBe('3P');
    expect(retailerChannel('Walmart-API-US')).toBe('API');
    expect(retailerChannel('Rappi-Turbo-BR')).toBe('WEB');      // "app" inside a word is not a channel
    expect(retailerChannel('Media-Markt-DE')).toBe('WEB');
    expect(retailerChannel(null)).toBe('WEB');
  });
});

describe('scenario 1: non-web retailer samples', () => {
  it('previews them separately and records them as NOT_WEB_RETAILER before anything is queued', async () => {
    const { app, db, worker } = setup();
    const p = await request(app).post('/api/uploads/preview').send({ filename: 'mixed.csv', content: file, filter_attribute: 'all' });
    expect(p.body).toMatchObject({ samples: 3, not_web_retailer: 4 });
    expect((db.prepare('SELECT COUNT(*) n FROM investigations').get() as any).n).toBe(0); // preview writes nothing

    const r = await upload(app);
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ samples: 3, not_web_retailer: 4 });
    const rows = rowsOf(db);
    const notWeb = rows.filter((x) => x.status === 'NOT_WEB_RETAILER');
    // APP without screenshot, 3P, both API samples (an .html archive is not a screenshot). APP with a screenshot is investigated.
    expect(notWeb.map((x) => x.retailer).sort()).toEqual(['Amazon-3P-US', 'Tesco-APP-UK', 'Walmart-API-US', 'Walmart-API-US']);
    expect(rows.filter((x) => x.status === 'QUEUED').map((x) => x.retailer).sort()).toEqual(['Media-Markt-DE', 'Media-Markt-DE', 'Tesco-APP-UK']);
    expect(notWeb.find((x) => x.retailer === 'Tesco-APP-UK')).toMatchObject({ product_no: 'B08LNRTZCV', issue_type: 'null-issues', attribute: 'extract.price' });

    // The worker never picks them up; they are not failures, not classified, and can't be re-run.
    const s0 = (await request(app).get('/api/dashboard/summary')).body;
    expect(s0).toMatchObject({ not_web_retailer: 4, pending: 3 });
    await drain(worker);
    const after = db.prepare(`SELECT status, classification, attempts, last_error FROM investigations WHERE status = 'NOT_WEB_RETAILER'`).all() as any[];
    expect(after).toHaveLength(4);
    after.forEach((x) => expect(x).toMatchObject({ classification: null, attempts: 0, last_error: null }));
    const s1 = (await request(app).get('/api/dashboard/summary')).body;
    expect(s1.failed ?? 0).toBe(0);
    expect(s1.processed).toBe(3);
    expect((await request(app).post(`/api/investigations/${notWeb[0].id}/rerun`)).status).toBe(409);
    const detail = (await request(app).get(`/api/investigations/${notWeb[0].id}`)).body;
    expect(detail.skipped.reason).toMatch(/without a screenshot/);
    const up = (await request(app).get('/api/uploads')).body[0];
    expect(up).toMatchObject({ samples: 7, not_web: 4, linked: 7 });
  });
});

describe('scenario 1b: web retailer without screenshots (e.g. Albertsons-US)', () => {
  it('is not a web retailer either: ignored at upload, flagged in the preview, kept for the report', async () => {
    const { app, db } = setup();
    const content = `anomaly_id\n${id(5)}\n${id(1)}\n`;
    const p = await request(app).post('/api/uploads/preview').send({ filename: 'a.csv', content, filter_attribute: 'all' });
    expect(p.body).toMatchObject({ samples: 2, not_web_retailer: 2 });
    const alb = p.body.anomalies.find((x: any) => x.retailer === 'Albertsons-US');
    expect(alb).toMatchObject({ samples_planned: 0, samples_not_web: 2, not_web: true });
    expect(alb.channel).toBeUndefined();                                       // a web retailer by name
    const r = await request(app).post('/api/uploads').send({ filename: 'a.csv', content, uploaded_by: 'eng1', filter_attribute: 'all' });
    expect(r.body).toMatchObject({ samples: 2, not_web_retailer: 2 });
    const rows = db.prepare(`SELECT status, retailer, product_no, json_extract(outcome_json, '$.skipped.reason') reason FROM investigations WHERE retailer = 'Albertsons-US'`).all() as any[];
    expect(rows).toHaveLength(2);
    rows.forEach((x) => { expect(x.status).toBe('NOT_WEB_RETAILER'); expect(x.reason).toMatch(/No screenshot URL/); });
    expect(rows.map((x) => x.product_no).sort()).toEqual(['108100452', '970107876']);
  });
});

describe('scenario 2: serial numbers', () => {
  it('numbers each upload 1..N in file order and restarts after every clear', async () => {
    const { app, db } = setup();
    for (let cycle = 0; cycle < 3; cycle++) {
      expect((await upload(app)).status).toBe(202);
      const rows = rowsOf(db);
      expect(rows.map((x) => x.serial_no)).toEqual([1, 2, 3, 4, 5, 6, 7]);          // no gaps, no duplicates
      // File order: anomaly 3 (3P) first, then 1 (web, 2 samples), 4 (API, 2), 2 (APP, 2).
      expect(rows.map((x) => x.retailer)).toEqual(['Amazon-3P-US', 'Media-Markt-DE', 'Media-Markt-DE', 'Walmart-API-US', 'Walmart-API-US', 'Tesco-APP-UK', 'Tesco-APP-UK']);
      // With nothing kept, ids restart too (AUTOINCREMENT counter reset).
      expect(Math.min(...rows.map((x) => x.id))).toBe(1);
      const c = await request(app).post('/api/data/clear').send({ confirm: 'CLEAR' });
      expect(c.status).toBe(200);
      expect((db.prepare('SELECT COUNT(*) n FROM investigations').get() as any).n).toBe(0);
      expect(db.prepare(`SELECT typeof(seq) t, seq FROM sqlite_sequence WHERE name = 'investigations'`).get()).toMatchObject({ t: 'integer', seq: 0 });
    }
  });

  it('keeps samples with feedback, and still starts the next upload at serial 1', async () => {
    const { app, db } = setup();
    await upload(app);
    const kept = rowsOf(db).find((x) => x.status === 'QUEUED')!;
    db.prepare(`UPDATE investigations SET status='COMPLETED', classification='TRUE_ANOMALY' WHERE id=?`).run(kept.id);
    db.prepare(`INSERT INTO feedback (investigation_id, anomaly_id, sample_key, engineer_classification, agrees, engineer) VALUES (?,?,?,?,?,?)`).run(kept.id, id(1), kept.sample_key, 'TRUE_ANOMALY', 1, 'eng1');
    await request(app).post('/api/data/clear').send({ confirm: 'CLEAR' });
    expect((db.prepare('SELECT COUNT(*) n FROM investigations').get() as any).n).toBe(1);
    await upload(app);
    expect(rowsOf(db).map((x) => x.serial_no)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rowsOf(db).some((x) => x.id === kept.id)).toBe(true);                 // the kept sample is reused, not duplicated
  });
});

describe('scenario 3: review queue fields', () => {
  it('lists retailer, attribute, issue type and serial for every sample, and filters by issue type', async () => {
    const { app, db } = setup();
    await upload(app);
    const list = (await request(app).get('/api/investigations?limit=500')).body;
    expect(list.total).toBe(7);
    for (const r of list.items) {
      expect(r.retailer).toBeTruthy(); expect(r.attribute).toBe('extract.price'); expect(r.issue_type).toMatch(/issues$/);
      expect(r.serial_no).toBeGreaterThan(0); expect(r.upload_id).toBeGreaterThan(0);
    }
    const nn = (await request(app).get('/api/investigations?issue_type=null-issues')).body;
    expect(nn.total).toBe(4);
    expect(db).toBeTruthy();
  });
});

describe('scenario 4: report', () => {
  it('exports every sample of the filter, skipped non-web samples included, newest data only', async () => {
    const { app, db, worker } = setup();
    await upload(app);
    await request(app).post('/api/data/clear').send({ confirm: 'CLEAR' });  // stale data must not appear
    const up = await upload(app);
    await drain(worker);
    const res = await request(app).get(`/api/report.csv?upload_id=${up.body.id}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="investigation-report-upload-\d+-\d+\.csv"/);
    const [head, ...body] = csvRows(res.text);
    expect(head!.slice(0, 10)).toEqual(['ID', 'Upload', 'Product Number', 'Product Name', 'Product URL', 'Retailer', 'Country', 'Attribute', 'Issue Type', 'Investigation Status']);
    expect(body).toHaveLength(7);
    const col = (n: string) => head!.indexOf(n);
    expect(body.map((r) => r[col('ID')])).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(head).toContain('Internal ID');
    const notWeb = body.filter((r) => r[col('Investigation Status')] === 'Not a Web Retailer');
    expect(notWeb).toHaveLength(4);
    notWeb.forEach((r) => { expect(r[col('Classification')]).toBe(''); expect(r[col('Details')]).toMatch(/without a screenshot URL/); });
    const web = body.filter((r) => r[col('Retailer')] === 'Media-Markt-DE');
    web.forEach((r) => { expect(r[col('Investigation Status')]).toBe('Completed'); expect(r[col('Classification')]).not.toBe(''); expect(r[col('Screenshot URL')]).toBe(shot); });
    // Matches the dashboard list for the same filter.
    expect((await request(app).get(`/api/investigations?upload_id=${up.body.id}`)).body.total).toBe(body.length);
    // A formula in the data is neutralised.
    expect(body.find((r) => r[col('Retailer')] === 'Amazon-3P-US')![col('Extracted Value')]).toBe(`'=HYPERLINK("x")`);
    expect(db).toBeTruthy();
  });

  it('quotes CSV cells safely', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('-12.5')).toBe('-12.5');
    expect(csvCell('+1 555')).toBe("'+1 555");
    expect(csvCell(null)).toBe('');
  });
});

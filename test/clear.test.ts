import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { openDb, type Db } from '../src/server/db.js';
import { clearData, ClearBlockedError } from '../src/server/clear.js';
import { createApp } from '../src/server/app.js';

const silent = { info() {}, warn() {}, error() {} };
const count = (db: Db, t: string) => (db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;

function seed() {
  const db = openDb(':memory:');
  const inv = (n: number, status = 'COMPLETED') => Number(db.prepare(`INSERT INTO investigations (sample_key, pipeline_version, anomaly_id, occurrence_id, evidence_index, status) VALUES (?,?,?,?,?,?)`)
    .run(`k${n}`, 'compare-v3', 'a', 'o', n, status).lastInsertRowid);
  const ids = [1, 2, 3, 4, 5].map((n) => inv(n));
  const up = (name: string) => Number(db.prepare(`INSERT INTO uploads (filename, uploaded_by, anomalies, samples) VALUES (?,?,1,1)`).run(name, 'eng').lastInsertRowid);
  const u1 = up('first.csv'), u2 = up('second.csv');
  const link = db.prepare('INSERT INTO upload_items (upload_id, investigation_id) VALUES (?,?)');
  [ids[0], ids[1], ids[2]].forEach((i) => link.run(u1, i));
  [ids[2], ids[3], ids[4]].forEach((i) => link.run(u2, i));   // ids[2] is in both uploads
  db.prepare(`INSERT INTO agent_results (investigation_id, attempt, agent, status, started_at, finished_at) VALUES (?,1,'x','OK','t','t')`).run(ids[0]);
  db.prepare(`INSERT INTO feedback (investigation_id, anomaly_id, sample_key, engineer_classification, agrees, engineer) VALUES (?,?,?,?,?,?)`).run(ids[1], 'a', 'k2', 'TRUE_ANOMALY', 1, 'eng');
  const hub = db.prepare(`INSERT INTO hub_actions (investigation_id, sample_key, anomaly_id, occurrence_id, evidence_index, verdict, reason, mode, status) VALUES (?,?,?,?,?,?,?,?,?)`);
  hub.run(ids[0], 'k1', 'a', 'o', 0, 'true_anomaly', 'r', 'SHADOW', 'RECOMMENDED');
  hub.run(ids[4], 'k5', 'a', 'o', 4, 'false_positive', 'r', 'APPROVAL', 'CONFIRMED');   // reached the Hub
  return { db, ids, u1, u2 };
}

describe('clearData', () => {
  it('clears everything except samples with feedback or Hub writes', () => {
    const { db } = seed();
    const r = clearData(db);
    expect(r).toEqual({ investigations: 3, uploads: 0, feedback: 0, kept_with_feedback: 1, kept_hub_audit: 1 });
    expect(count(db, 'investigations')).toBe(2);
    expect(count(db, 'agent_results')).toBe(0);                                   // cascaded
    expect(count(db, 'hub_actions')).toBe(1);                                     // the confirmed one stays
    expect(count(db, 'feedback')).toBe(1);
  });

  it('can drop feedback too, but never the Hub audit trail', () => {
    const { db } = seed();
    const r = clearData(db, { keepFeedback: false });
    expect(r).toMatchObject({ investigations: 4, feedback: 1, kept_with_feedback: 0, kept_hub_audit: 1 });
    expect(count(db, 'investigations')).toBe(1);
    expect(count(db, 'uploads')).toBe(1);   // second.csv still links the kept sample
  });

  it('clears one upload, leaving samples shared with another upload', () => {
    const { db, ids, u1 } = seed();
    const r = clearData(db, { uploadId: u1 });
    expect(r).toMatchObject({ investigations: 1, uploads: 1, kept_with_feedback: 1 });
    const left = (db.prepare('SELECT id FROM investigations ORDER BY id').all() as { id: number }[]).map((x) => x.id);
    expect(left).toEqual([ids[1], ids[2], ids[3], ids[4]]);
  });

  it('refuses while a sample is running, and for unknown uploads', () => {
    const { db } = seed();
    db.prepare(`UPDATE investigations SET status = 'RUNNING' WHERE evidence_index = 4`).run();
    expect(() => clearData(db)).toThrow(ClearBlockedError);
    expect(count(db, 'investigations')).toBe(5);
    expect(() => clearData(db, { uploadId: 999 })).toThrow(/not found/);
  });
});

describe('POST /api/data/clear', () => {
  it('requires the confirmation word and reports what was cleared', async () => {
    const { db } = seed();
    const app = createApp({ db, hub: {} as any, history: {} as any, today: () => '2026-12-07', log: silent });
    expect((await request(app).post('/api/data/clear').send({})).status).toBe(400);
    expect(count(db, 'investigations')).toBe(5);
    const r = await request(app).post('/api/data/clear').send({ confirm: 'CLEAR' });
    expect(r.status).toBe(200);
    expect(r.body.investigations).toBe(3);
  });

  it('dashboard summary and accuracy work when filtered by upload (feedback join)', async () => {
    const { db, u1 } = seed();
    const app = createApp({ db, hub: {} as any, history: {} as any, today: () => '2026-12-07', log: silent });
    expect((await request(app).get(`/api/dashboard/summary?upload_id=${u1}&version=all`)).status).toBe(200);
    expect((await request(app).get(`/api/dashboard/accuracy?upload_id=${u1}&anomaly_id=a&version=all`)).status).toBe(200);
  });
});

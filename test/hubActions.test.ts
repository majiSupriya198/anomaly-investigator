import { describe, expect, it } from 'vitest';
import { openDb } from '../src/server/db.js';
import { prepareAction, approveAction, submitAction, type HubActionRow } from '../src/server/hubActions.js';
import { confirmsSignal, type HubWriter, type ReviewSignal } from '../src/integrations/hubWriter.js';
import type { Decision } from '../src/core/rules/decide.js';

const A = '7825eae4-c12f-46ab-acf1-713a0623715d', O = 'e25a5b0f-377e-4c0f-9a89-6795c0c02f5b';
const evidence = [{ url: 'https://storage.googleapis.com/b/storage/Bol-NL/pages/2026/12/05/detail/adaab438a1ce2bf2003e9759dca0b944669df9b2.jpg', presence: 'absent' }];
const decision = (o: Partial<Decision> = {}): Decision => ({
  classification: 'FALSE_ANOMALY', root_cause: 'LEGITIMATE_WEBSITE_STATE_CHANGE', root_cause_detail: 'OUT_OF_STOCK', confidence: 'HIGH', confidence_score: 92,
  score: { score: 92, raw: 92, capped_at: null, signals: [], contradictions: 0 }, eligibility: 'AUTO', rule_id: 'S7_absent_confirmed', retailer_rule: null, evidence_path: 'VISION',
  reason: 'Out of stock, no price shown.', supporting_evidence: ['B shows "Niet leverbaar"'], contradictory_evidence: [], missing_evidence: [], open_questions: [],
  recommended_action: '', retry_recommended: false, evidence_completeness: {},
  comparison: { anomaly_id: A, product_no: '9300000233593368', attribute: 'extract.price', attribute_kind: 'price', anomaly_timestamp: '2026-12-05T10:00:00Z',
    extracted_value: null, extracted_source: 'dbx_same_crawl', extracted_ts: '2026-12-05T10:00:00Z', screenshot_url: evidence[0].url, screenshot_ts: '2026-12-05T10:00:00Z', screenshot_date_matches: true,
    screenshot_value: null, screenshot_value_state: 'ABSENT', screenshot_absence_evidence: 'Niet leverbaar', screenshot_valid: true, screenshot_readable: true,
    identity_match: 'MATCH', identity_on_screenshot: true, normalized_extracted: 'absent', normalized_screenshot: 'absent', result: 'BOTH_ABSENT', final_classification: 'FALSE_ANOMALY', explanation: 'Out of stock, no price shown.' },
  ...o,
});

function setup(d: Decision, hubState: { review_status?: string | null; labels?: unknown } = {}) {
  const db = openDb(':memory:');
  const sk = `${A}/${O}/0`;
  const id = Number(db.prepare(`INSERT INTO investigations (sample_key, pipeline_version, anomaly_id, occurrence_id, evidence_index, status, classification, outcome_json) VALUES (?,?,?,?,?,?,?,?)`)
    .run(sk, 'price-v2', A, O, 0, 'COMPLETED', d.classification, JSON.stringify({ product: { combined: 'MATCH' }, context: { evidence: evidence[0] } })).lastInsertRowid);
  const hub = {
    getAnomaly: async () => ({ id: A, review_status: hubState.review_status ?? null }),
    getOccurrences: async () => [{ id: O, evidence_with_reasoning: JSON.stringify(evidence), sample_classifications: hubState.labels ?? null }],
    listAnomalies: async () => ({ items: [], total: 0 }),
  } as any;
  return { db, hub, inv: { id, sample_key: sk, anomaly_id: A, occurrence_id: O, evidence_index: 0 } };
}

const echoWriter = (calls: ReviewSignal[], status = 200, tamper?: (b: any) => any): HubWriter => ({
  name: 'fake', configured: true,
  async submitReviewSignal(anomalyId, s) {
    calls.push(s);
    const body = { id: 'sig-1', anomaly_id: anomalyId, occurrence_id: s.occurrence_id, evidence_index: s.evidence_index, signal_type: s.verdict, status: 'pending', reason: s.fpReason, reviewed_by: 'svc', reviewed_at: '2026-12-07T10:00:00Z' };
    return { status, body: tamper ? tamper(body) : status < 300 ? body : { detail: 'boom' } };
  },
});
const row = (db: any, id: number) => db.prepare('SELECT * FROM hub_actions WHERE id=?').get(id) as HubActionRow;

describe('Anomaly Hub actions', () => {
  it('SHADOW records a recommendation and never writes, even when approved', async () => {
    const { db, hub, inv } = setup(decision());
    const a = prepareAction(db, inv, decision(), 'SHADOW')!;
    expect(a.status).toBe('RECOMMENDED');
    expect(a.reason).toMatch(/^\[AI investigator compare-v4\]/);
    expect(() => approveAction(db, a.id, 'eng1', 'SHADOW')).toThrow(/SHADOW/);
    const calls: ReviewSignal[] = [];
    expect(await submitAction(db, hub, echoWriter(calls), { ...a, status: 'QUEUED' }, 'SHADOW')).toBe('shadow');
    expect(calls).toHaveLength(0);
  });
  it('manual-review decisions never produce an action', () => {
    const { db, inv } = setup(decision());
    expect(prepareAction(db, inv, decision({ classification: 'NEEDS_MANUAL_REVIEW', eligibility: 'NONE' }), 'AUTO')).toBeNull();
  });
  it('AUTO submits only AUTO-eligible decisions; APPROVAL-eligible ones wait for an engineer', () => {
    const { db, inv } = setup(decision());
    expect(prepareAction(db, inv, decision({ eligibility: 'APPROVAL', confidence_score: 70 }), 'AUTO')!.status).toBe('PENDING_APPROVAL');
    expect(prepareAction(db, inv, decision(), 'AUTO')!.status).toBe('QUEUED');
  });
  it('confirms only when the Hub echoes the same sample and reason, and never acts twice', async () => {
    const { db, hub, inv } = setup(decision());
    const a = prepareAction(db, inv, decision(), 'AUTO')!;
    const calls: ReviewSignal[] = [];
    expect(await submitAction(db, hub, echoWriter(calls), a, 'AUTO')).toBe('confirmed');
    expect(calls[0]).toMatchObject({ occurrence_id: O, evidence_index: 0, verdict: 'false_positive', scope_type: 'generic' });
    expect(row(db, a.id).status).toBe('CONFIRMED');
    expect(prepareAction(db, inv, decision(), 'AUTO')!.status).toBe('CONFIRMED'); // duplicate prevention
    const events = db.prepare('SELECT event FROM hub_action_events WHERE action_id=? ORDER BY id').all(a.id).map((e: any) => e.event);
    expect(events).toEqual(['auto_queued', 'submit', 'confirmed']);
  });
  it('a 2xx response that does not match the request is not a confirmed update', async () => {
    const { db, hub, inv } = setup(decision());
    const a = prepareAction(db, inv, decision(), 'AUTO')!;
    expect(await submitAction(db, hub, echoWriter([], 200, (b) => ({ ...b, evidence_index: 5 })), a, 'AUTO')).toBe('failed'); // may have been applied: no blind retry
    expect(row(db, a.id).last_error).toMatch(/does not match/);
  });
  it('server errors are retried with backoff, then marked failed', async () => {
    const { db, hub, inv } = setup(decision());
    let a = prepareAction(db, inv, decision(), 'AUTO')!;
    for (let i = 0; i < 3; i++) { await submitAction(db, hub, echoWriter([], 503), a, 'AUTO'); a = row(db, a.id); if (a.status === 'QUEUED') a = { ...a }; }
    expect(a.status).toBe('FAILED');
    expect(a.attempts).toBe(3);
  });
  it('never overrides an engineer: skips samples already labelled or anomalies reviewed the other way', async () => {
    const s1 = setup(decision(), { labels: [{ verdict: 'true_anomaly', fpReason: '' }] });
    const a1 = prepareAction(s1.db, s1.inv, decision(), 'AUTO')!;
    const calls: ReviewSignal[] = [];
    expect(await submitAction(s1.db, s1.hub, echoWriter(calls), a1, 'AUTO')).toBe('skipped');
    expect(row(s1.db, a1.id).last_error).toMatch(/engineer already labelled/);
    const s2 = setup(decision(), { review_status: 'false_positive' }); // even when it agrees: the upsert could replace an engineer's signal
    const a2 = prepareAction(s2.db, s2.inv, decision(), 'AUTO')!;
    expect(await submitAction(s2.db, s2.hub, echoWriter(calls), a2, 'AUTO')).toBe('skipped');
    expect(calls).toHaveLength(0);
  });
  it('a newer manual-review decision supersedes a pending recommendation', () => {
    const { db, inv } = setup(decision());
    const a = prepareAction(db, inv, decision(), 'SHADOW')!;
    expect(prepareAction(db, inv, decision({ classification: 'NEEDS_MANUAL_REVIEW', eligibility: 'NONE' }), 'SHADOW')).toBeNull();
    expect(row(db, a.id).status).toBe('SUPERSEDED');
  });
  it('confirmsSignal rejects non-2xx and mismatched reasons', () => {
    const s: ReviewSignal = { occurrence_id: O, evidence_index: 0, verdict: 'false_positive', fpReason: 'r', scope_type: 'generic' };
    expect(confirmsSignal(A, s, { status: 400, body: { detail: 'x' } }).confirmed).toBe(false);
    expect(confirmsSignal(A, s, { status: 200, body: { id: '1', anomaly_id: A, occurrence_id: O, evidence_index: 0, reason: 'other' } }).confirmed).toBe(false);
  });
});

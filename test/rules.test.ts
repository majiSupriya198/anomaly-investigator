// Decision table (compare-v3) on Media-Markt-DE price cases. Vision outputs are fixtures.
import { describe, expect, it } from 'vitest';
import { decide, type DecisionInput } from '../src/core/rules/decide.js';
import type { VisionResult, VisionShotFinding } from '../src/integrations/vision.js';
import type { HistoryStats } from '../src/core/history.js';

const shot = (role: VisionShotFinding['role'], o: Partial<VisionShotFinding> = {}): VisionShotFinding => ({
  role, available: true, product_identity: 'MATCH', visible_product_name: 'X', visible_product_number: '1',
  page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false,
  attribute_visibility: 'VISIBLE', visible_attribute_value: '49,99 €', attribute_location: 'buy box', attribute_bbox: null, value_state: 'DISPLAYED',
  out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: [], observations: '', ...o,
});
const vision = (a: Partial<VisionShotFinding>, d: Partial<VisionShotFinding>, c: Partial<VisionShotFinding>, extra: Partial<VisionResult> = {}): VisionResult => ({
  shots: [shot('A_previous_success', a), shot('anomaly_date', d), shot('C_latest', c)],
  layout_changed: false, legitimate_value_change: null, same_product_across_shots: 'YES',
  screenshot_comparison_summary: '', model_confidence: 'HIGH', verdict: 'CONCLUSIVE', ...extra,
});
const history: HistoryStats = {
  rows: 30, real_crawls: 30, imputed_rows: 0, with_value: 29, null_or_empty: 1, zero: 0, success_pct: 96.7, distinct_values: [49.99],
  last_success_before_anchor: { ts: '2026-11-29', value: 49.99, screenshot_url: 'a' }, first_failure_at_or_after: null, latest: null,
  stable_baseline_value: 49.99, baseline_reliability: 'RELIABLE', baseline_stability: 'STABLE', long_run_value: 49.99, last_value_change_before_failure: null, missing_days: 0, notes: [],
};
const base = (o: Partial<DecisionInput>): DecisionInput => ({
  retailer: 'Media-Markt-DE', attribute: 'extract.price', currency: 'EUR', extractedAtDetection: null, extractedSource: 'dbx_same_crawl',
  screenshot: { url: 's.jpg', ts: '2026-11-30T10:00:00Z', dateMatches: true }, productIdentity: 'MATCH', identityVisionConfirmed: true, history, vision: null, ...o,
});
const oos = { value_state: 'ABSENT' as const, attribute_visibility: 'NOT_VISIBLE' as const, visible_attribute_value: null, out_of_stock_shown: true, out_of_stock_text: 'Dieser Artikel ist bald wieder verfügbar' };

describe('decision table — Media-Markt-DE price', () => {
  it('price visible, extracted null → TRUE / EXTRACTION_FAILURE, HIGH, auto-eligible', () => {
    const d = decide(base({ vision: vision({}, {}, {}) }));
    expect([d.classification, d.root_cause, d.confidence, d.eligibility]).toEqual(['TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'HIGH', 'AUTO']);
  });
  it('legitimate price update → FALSE / LEGITIMATE_VALUE_CHANGE', () => {
    const d = decide(base({ extractedAtDetection: '39,99€', vision: vision({}, { visible_attribute_value: '39,99 €' }, { visible_attribute_value: '39,99 €' }) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'LEGITIMATE_VALUE_CHANGE']);
  });
  it('spinner on the anomaly-date screenshot → MANUAL / WEBSITE_LOADING_ISSUE with retry', () => {
    const d = decide(base({ vision: vision({}, { page_loading_status: 'SPINNER_OR_SKELETON', value_state: 'UNREADABLE' }, {}) }));
    expect([d.classification, d.root_cause, d.retry_recommended]).toEqual(['NEEDS_MANUAL_REVIEW', 'WEBSITE_LOADING_ISSUE', true]);
  });
  it('layout changed, extraction correct → FALSE / LAYOUT_CHANGE', () => {
    const d = decide(base({ extractedAtDetection: '49,99€', vision: vision({}, {}, {}, { layout_changed: true }) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'LAYOUT_CHANGE']);
  });
  it('out of stock, no price, extracted null → FALSE / LEGITIMATE_WEBSITE_STATE_CHANGE; the retailer rule is cited as support', () => {
    const d = decide(base({ vision: vision({}, oos, {}) }));
    expect([d.classification, d.root_cause, d.root_cause_detail, d.retailer_rule?.id]).toEqual(['FALSE_ANOMALY', 'LEGITIMATE_WEBSITE_STATE_CHANGE', 'OUT_OF_STOCK', 'MM-DE.price.oos']);
  });
  it('same, for a retailer with no rule → still FALSE: the screenshot is the evidence', () => {
    const d = decide(base({ retailer: 'Unconfigured-XX', vision: vision({}, oos, {}) }));
    expect([d.classification, d.retailer_rule]).toEqual(['FALSE_ANOMALY', null]);
  });
  it('CAPTCHA → MANUAL / WEBSITE_ERROR, never an extraction bug', () => {
    const d = decide(base({ vision: vision({}, { website_error: 'CAPTCHA', value_state: 'UNREADABLE' }, {}) }));
    expect([d.classification, d.root_cause]).toEqual(['NEEDS_MANUAL_REVIEW', 'WEBSITE_ERROR']);
  });
  it('loyalty points extracted on a sold-out page → TRUE / INCORRECT_EXTRACTION', () => {
    const d = decide(base({ extractedAtDetection: '795€', vision: vision({}, { ...oos, other_values_that_could_be_confused: ['+795 myMediaMarkt-Punkte'] }, {}) }));
    expect([d.classification, d.root_cause]).toEqual(['TRUE_ANOMALY', 'INCORRECT_EXTRACTION']);
  });
  it('a shifted baseline never changes a same-date decision and is not a contradiction', () => {
    const shifted = { ...history, stable_baseline_value: 1125, long_run_value: 247, baseline_stability: 'SHIFTED' as const, notes: ['Baseline shifted: recent value 1125 differs from the long-run value 247.'] };
    const d = decide(base({ history: shifted, extractedAtDetection: '795€', vision: vision({}, { ...oos }, {}) }));
    expect(d.classification).toBe('TRUE_ANOMALY');
    expect(d.contradictory_evidence).toEqual([]);
    expect(d.supporting_evidence.join(' ')).toMatch(/Baseline shifted/);
  });
  it('same-crawl availability disagreeing with the screenshot lowers confidence and blocks auto, not the decision', () => {
    const av = { state: 'IN_STOCK', signals: [], strong_oos_sources: 0, price_lost_when_oos_started: null, summary: 'in stock (JSON-LD)' } as any;
    const d = decide(base({ availability: av, vision: vision({}, { out_of_stock_shown: true }, {}) }));
    expect([d.classification, d.eligibility]).toEqual(['TRUE_ANOMALY', 'APPROVAL']);
    expect(d.contradictory_evidence.length).toBe(1);
  });
  it('identity mismatch → MANUAL / PRODUCT_MISMATCH', () => {
    const d = decide(base({ vision: vision({}, { product_identity: 'MISMATCH' }, {}) }));
    expect([d.classification, d.root_cause]).toEqual(['NEEDS_MANUAL_REVIEW', 'PRODUCT_MISMATCH']);
  });
  it('identity uncertain everywhere → MANUAL', () => {
    const d = decide(base({ productIdentity: 'UNCERTAIN', identityVisionConfirmed: false, vision: vision({}, { product_identity: 'UNCERTAIN' }, {}) }));
    expect([d.classification, d.root_cause, d.confidence]).toEqual(['NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'LOW']);
  });
});

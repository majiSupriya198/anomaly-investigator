import { describe, expect, it } from 'vitest';
import { decidePrice, type PriceDecisionInput } from '../src/core/rules/price.js';
import type { VisionResult, VisionShotFinding } from '../src/integrations/vision.js';
import type { HistoryStats } from '../src/core/history.js';

const shot = (role: VisionShotFinding['role'], o: Partial<VisionShotFinding> = {}): VisionShotFinding => ({
  role, available: true, product_identity: 'MATCH', visible_product_name: 'X', visible_product_number: '1',
  page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false,
  attribute_visibility: 'VISIBLE', visible_attribute_value: '49,99 €', attribute_location: 'buy box', attribute_bbox: null,
  out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: [], observations: '', ...o,
});
const vision = (a: Partial<VisionShotFinding>, b: Partial<VisionShotFinding>, c: Partial<VisionShotFinding>, extra: Partial<VisionResult> = {}): VisionResult => ({
  shots: [shot('A_previous_success', a), shot('B_first_anomaly', b), shot('C_latest', c)],
  layout_changed: false, legitimate_value_change: null, same_product_across_shots: 'YES',
  screenshot_comparison_summary: '', model_confidence: 'HIGH', verdict: 'CONCLUSIVE', ...extra,
});
const history: HistoryStats = {
  rows: 30, real_crawls: 30, imputed_rows: 0, with_value: 29, null_or_empty: 1, zero: 0, success_pct: 96.7, distinct_values: [49.99],
  last_success_before_anchor: { ts: '2026-11-29', value: 49.99, screenshot_url: 'a' }, first_failure_at_or_after: null, latest: null,
  stable_baseline_value: 49.99, baseline_reliability: 'RELIABLE', baseline_stability: 'STABLE', long_run_value: 49.99, last_value_change_before_failure: null, missing_days: 0, notes: [],
};
const base = (o: Partial<PriceDecisionInput>): PriceDecisionInput => ({
  extractedAtDetection: null, productIdentity: 'MATCH', history, vision: null, retailerAllowsMissingPriceWhenOOS: true, ...o,
});

describe('decidePrice — spec scenarios', () => {
  it('A: price visible, extracted null → TRUE / EXTRACTION_FAILURE, HIGH', () => {
    const d = decidePrice(base({ extractedAtDetection: null, vision: vision({}, {}, {}) }));
    expect([d.classification, d.root_cause, d.confidence]).toEqual(['TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'HIGH']);
  });
  it('B: legitimate price update → FALSE / LEGITIMATE_VALUE_CHANGE', () => {
    const d = decidePrice(base({ extractedAtDetection: '39,99€', vision: vision({}, { visible_attribute_value: '39,99 €' }, { visible_attribute_value: '39,99 €' }) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'LEGITIMATE_VALUE_CHANGE']);
  });
  it('C: spinner at detection → MANUAL / WEBSITE_LOADING_ISSUE with retry', () => {
    const d = decidePrice(base({ vision: vision({}, { page_loading_status: 'SPINNER_OR_SKELETON', attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null }, {}) }));
    expect([d.classification, d.root_cause, d.retry_recommended]).toEqual(['NEEDS_MANUAL_REVIEW', 'WEBSITE_LOADING_ISSUE', true]);
  });
  it('D: layout changed, extraction correct → FALSE / LAYOUT_CHANGE', () => {
    const d = decidePrice(base({ extractedAtDetection: '49,99€', vision: vision({}, {}, {}, { layout_changed: true }) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'LAYOUT_CHANGE']);
  });
  it('E: OOS, no price, extracted null → FALSE / VALUE_MISSING', () => {
    const d = decidePrice(base({ vision: vision({}, { attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, out_of_stock_shown: true, out_of_stock_text: 'Dieser Artikel ist bald wieder verfügbar' }, {}) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'VALUE_MISSING']);
  });
  it('E without retailer rule → MANUAL', () => {
    const d = decidePrice(base({ retailerAllowsMissingPriceWhenOOS: false, vision: vision({}, { attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, out_of_stock_shown: true }, {}) }));
    expect(d.classification).toBe('NEEDS_MANUAL_REVIEW');
  });
  it('F: CAPTCHA → MANUAL / WEBSITE_ERROR, never an extraction bug', () => {
    const d = decidePrice(base({ vision: vision({}, { website_error: 'CAPTCHA', attribute_visibility: 'NOT_VISIBLE' }, {}) }));
    expect([d.classification, d.root_cause]).toEqual(['NEEDS_MANUAL_REVIEW', 'WEBSITE_ERROR']);
  });
  it('loyalty points extracted on sold-out page → TRUE / INCORRECT_EXTRACTION', () => {
    const d = decidePrice(base({ extractedAtDetection: '795€', vision: vision({}, { attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, out_of_stock_shown: true, other_values_that_could_be_confused: ['+795 myMediaMarkt-Punkte'] }, {}) }));
    expect([d.classification, d.root_cause]).toEqual(['TRUE_ANOMALY', 'INCORRECT_EXTRACTION']);
  });
  it('shifted baseline is a contradiction → confidence LOW even when the decision holds', () => {
    const shifted = { ...history, stable_baseline_value: 1125, long_run_value: 247, baseline_stability: 'SHIFTED' as const, notes: ['Baseline shifted: recent value 1125 differs from the long-run value 247.'] };
    const d = decidePrice(base({ history: shifted, extractedAtDetection: '795€', vision: vision({}, { attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, out_of_stock_shown: true }, {}) }));
    expect(d.classification).toBe('TRUE_ANOMALY');
    expect(d.confidence).toBe('LOW');
    expect(d.contradictory_evidence.join(' ')).toMatch(/Baseline shifted/);
  });
  it('identity uncertain → MANUAL even if everything else agrees', () => {
    const d = decidePrice(base({ productIdentity: 'UNCERTAIN', vision: vision({}, {}, {}) }));
    expect([d.classification, d.root_cause, d.confidence]).toEqual(['NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'LOW']);
  });
  it('identity mismatch → MANUAL / PRODUCT_MISMATCH', () => {
    const d = decidePrice(base({ vision: vision({}, { product_identity: 'MISMATCH' }, {}) }));
    expect([d.classification, d.root_cause]).toEqual(['NEEDS_MANUAL_REVIEW', 'PRODUCT_MISMATCH']);
  });
  it('no history → at most MEDIUM', () => {
    const d = decidePrice(base({ history: null, vision: vision({}, {}, {}) }));
    expect(d.confidence).toBe('MEDIUM');
  });
});

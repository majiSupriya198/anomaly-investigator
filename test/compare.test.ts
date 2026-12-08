// compare-v3: screenshot-based classification. The ten test cases from the brief, value normalisation, and the guards
// (wrong-date screenshot, unexplained absence, history never overriding the same-date comparison).
// All vision outputs here are fixtures: no vision model is called.
import { describe, expect, it } from 'vitest';
import { decide, type DecisionInput } from '../src/core/rules/decide.js';
import { compareValues, normalizeValue } from '../src/core/compare/values.js';
import { normalizePrice, pricesEqual } from '../src/core/normalize/price.js';
import type { VisionResult, VisionShotFinding } from '../src/integrations/vision.js';
import type { HistoryStats } from '../src/core/history.js';

const finding = (role: VisionShotFinding['role'], o: Partial<VisionShotFinding> = {}): VisionShotFinding => ({
  role, available: true, product_identity: 'MATCH', visible_product_name: 'Thermosbeker', visible_product_number: '9300000233593368',
  page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false,
  attribute_visibility: 'VISIBLE', visible_attribute_value: '€10.99', attribute_location: 'buy box', attribute_bbox: null,
  value_state: 'DISPLAYED', absence_evidence: null, availability_shown: 'IN_STOCK',
  out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: [], observations: '', ...o,
});
/** Vision result with the anomaly-date screenshot first; A and C are optional context. */
const vision = (d: Partial<VisionShotFinding>, extra: Partial<VisionResult> = {}, ctx: { A?: Partial<VisionShotFinding>; C?: Partial<VisionShotFinding> } = {}): VisionResult => ({
  shots: [finding('anomaly_date', d), ...(ctx.A ? [finding('A_previous_success', ctx.A)] : []), ...(ctx.C ? [finding('C_latest', ctx.C)] : [])],
  layout_changed: false, legitimate_value_change: null, same_product_across_shots: 'YES', screenshot_comparison_summary: '', model_confidence: 'HIGH', verdict: 'CONCLUSIVE', ...extra,
});
const history = (o: Partial<HistoryStats> = {}): HistoryStats => ({
  rows: 30, real_crawls: 30, imputed_rows: 0, with_value: 29, null_or_empty: 1, zero: 0, success_pct: 96.7, distinct_values: [10.99],
  last_success_before_anchor: { ts: '2026-11-29T10:00:00Z', value: 10.99, screenshot_url: 'a' }, first_failure_at_or_after: null, latest: null,
  stable_baseline_value: 10.99, baseline_reliability: 'RELIABLE', baseline_stability: 'STABLE', long_run_value: 10.99, last_value_change_before_failure: null, missing_days: 0, notes: [], ...o,
});
const SHOT = { url: 'https://storage.googleapis.com/ef-prod-gather-v2/storage/Bol-NL/pages/2026/11/30/detail/x.jpg', ts: '2026-11-30T15:00:00Z', dateMatches: true };
const base = (o: Partial<DecisionInput>): DecisionInput => ({
  retailer: 'Unconfigured-XX', attribute: 'extract.price', currency: 'EUR',
  anomaly: { id: 'a1', productNo: '9300000233593368', ts: '2026-11-30T15:00:00Z' },
  extractedAtDetection: '€10.99', extractedSource: 'dbx_same_crawl', screenshot: SHOT,
  productIdentity: 'MATCH', identityVisionConfirmed: true, history: history(), vision: vision({}), ...o,
});

describe('the ten test cases from the brief', () => {
  it('1. extracted price €10.99, screenshot €10.99 → FALSE ANOMALY', () => {
    const d = decide(base({}));
    expect([d.classification, d.comparison.result, d.comparison.final_classification]).toEqual(['FALSE_ANOMALY', 'MATCH', 'FALSE_ANOMALY']);
    expect(d.root_cause).toBe('EXTRACTION_CORRECT');
    expect(d.comparison.explanation).toMatch(/match/i);
  });
  it('2. extracted price NULL, screenshot €10.99 → TRUE ANOMALY', () => {
    const d = decide(base({ extractedAtDetection: null }));
    expect([d.classification, d.root_cause, d.comparison.result]).toEqual(['TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'MISSING_IN_EXTRACTION']);
  });
  it('3. extracted price €12.99, screenshot €10.99 → TRUE ANOMALY', () => {
    const d = decide(base({ extractedAtDetection: '€12.99' }));
    expect([d.classification, d.root_cause, d.comparison.result]).toEqual(['TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'MISMATCH']);
    expect(d.comparison.explanation).toMatch(/differ/);
  });
  it('4. extracted price NULL, screenshot confirms out of stock with no price → FALSE ANOMALY (no retailer rule needed)', () => {
    const d = decide(base({ extractedAtDetection: null, vision: vision({ value_state: 'ABSENT', attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, out_of_stock_shown: true, out_of_stock_text: 'Niet leverbaar', availability_shown: 'OUT_OF_STOCK' }) }));
    expect([d.classification, d.root_cause, d.root_cause_detail, d.comparison.result]).toEqual(['FALSE_ANOMALY', 'LEGITIMATE_WEBSITE_STATE_CHANGE', 'OUT_OF_STOCK', 'BOTH_ABSENT']);
  });
  it('5. extracted availability OUT_OF_STOCK, screenshot shows OUT_OF_STOCK → FALSE ANOMALY', () => {
    const d = decide(base({ attribute: 'extract.outOfStock', extractedAtDetection: 'OUT OF STOCK', vision: vision({ visible_attribute_value: 'Sold out', availability_shown: 'OUT_OF_STOCK', out_of_stock_shown: true }) }));
    expect([d.classification, d.comparison.result, d.comparison.normalized_extracted, d.comparison.normalized_screenshot]).toEqual(['FALSE_ANOMALY', 'MATCH', 'OUT_OF_STOCK', 'OUT_OF_STOCK']);
  });
  it('6. extracted availability IN_STOCK, screenshot shows OUT_OF_STOCK → TRUE ANOMALY', () => {
    const d = decide(base({ attribute: 'extract.outOfStock', extractedAtDetection: 'IN_STOCK', vision: vision({ visible_attribute_value: 'Out of stock', availability_shown: 'OUT_OF_STOCK', out_of_stock_shown: true }) }));
    expect([d.classification, d.root_cause, d.comparison.result]).toEqual(['TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'MISMATCH']);
    // The crawler stores null when it did not flag the product: also a claim of "in stock".
    const n = decide(base({ attribute: 'extract.outOfStock', extractedAtDetection: null, vision: vision({ availability_shown: 'OUT_OF_STOCK', out_of_stock_shown: true }) }));
    expect(n.classification).toBe('TRUE_ANOMALY');
  });
  it('7. screenshot is unreadable → MANUAL REVIEW', () => {
    const d = decide(base({ vision: vision({ value_state: 'UNREADABLE', attribute_visibility: 'UNCERTAIN', visible_attribute_value: null }, { verdict: 'INCONCLUSIVE' }) }));
    expect([d.classification, d.rule_id, d.comparison.final_classification]).toEqual(['NEEDS_MANUAL_REVIEW', 'S4_unreadable', 'MANUAL_REVIEW']);
    expect(d.comparison.screenshot_readable).toBe(false);
  });
  it('8. screenshot belongs to a different product → MANUAL REVIEW', () => {
    const d = decide(base({ vision: vision({ product_identity: 'MISMATCH', visible_product_number: '123' }) }));
    expect([d.classification, d.root_cause, d.comparison.identity_match]).toEqual(['NEEDS_MANUAL_REVIEW', 'PRODUCT_MISMATCH', 'MISMATCH']);
  });
  it('9. historical value differs, but extracted matches the anomaly-date screenshot → FALSE ANOMALY', () => {
    const shifted = history({ stable_baseline_value: 10.99, long_run_value: 9.99, baseline_stability: 'SHIFTED', last_success_before_anchor: { ts: '2026-11-29T10:00:00Z', value: 10.99, screenshot_url: 'a' }, notes: ['Baseline shifted: recent value 10.99 differs from the long-run value 9.99.'] });
    const d = decide(base({ extractedAtDetection: '€12.99', history: shifted, vision: vision({ visible_attribute_value: '€12.99' }) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'LEGITIMATE_VALUE_CHANGE']);
    expect(d.contradictory_evidence).toEqual([]);   // history is context, never a contradiction
  });
  it('10. screenshot shows a valid value, extracted field is empty or incorrect → TRUE ANOMALY', () => {
    expect(decide(base({ extractedAtDetection: '' })).classification).toBe('TRUE_ANOMALY');
    expect(decide(base({ extractedAtDetection: 'N/A' })).root_cause).toBe('EXTRACTION_FAILURE');
    const garbage = decide(base({ extractedAtDetection: 'Add to cart' }));
    expect([garbage.classification, garbage.root_cause]).toEqual(['TRUE_ANOMALY', 'INCORRECT_EXTRACTION']);
  });
});

describe('ratings and review counts', () => {
  it('rating 4.5 vs screenshot "4,5 von 5" → FALSE; NULL vs 4.5 → TRUE', () => {
    expect(decide(base({ attribute: 'feedback.avgRating', extractedAtDetection: 4.5, vision: vision({ visible_attribute_value: '4,5 von 5 Sternen' }) })).classification).toBe('FALSE_ANOMALY');
    expect(decide(base({ attribute: 'feedback.avgRating', extractedAtDetection: null, vision: vision({ visible_attribute_value: '4.5' }) })).classification).toBe('TRUE_ANOMALY');
  });
  it('no rating with "No reviews yet" on the page, extracted NULL → FALSE', () => {
    const d = decide(base({ attribute: 'feedback.avgRating', extractedAtDetection: null, vision: vision({ value_state: 'ABSENT', visible_attribute_value: null, absence_evidence: 'No reviews yet' }) }));
    expect([d.classification, d.root_cause_detail]).toEqual(['FALSE_ANOMALY', 'VALUE_NOT_DISPLAYED']);
  });
  it('review count "(1,234)" vs 1234 → FALSE; 1243 → TRUE', () => {
    expect(decide(base({ attribute: 'feedback.commentCount', extractedAtDetection: 1234, vision: vision({ visible_attribute_value: '(1,234)' }) })).classification).toBe('FALSE_ANOMALY');
    expect(decide(base({ attribute: 'feedback.commentCount', extractedAtDetection: '1243', vision: vision({ visible_attribute_value: '1.234 Bewertungen' }) })).classification).toBe('TRUE_ANOMALY');
  });
});

describe('guards: manual review only when a reliable comparison is impossible', () => {
  it('no anomaly-date screenshot → manual (non-price) / archive fallback (price)', () => {
    const r = decide(base({ attribute: 'feedback.avgRating', screenshot: null, vision: null }));
    expect([r.classification, r.rule_id]).toEqual(['NEEDS_MANUAL_REVIEW', 'S0_no_screenshot']);
    const p = decide(base({ screenshot: null, vision: null }));
    expect([p.classification, p.evidence_path, p.rule_id]).toEqual(['NEEDS_MANUAL_REVIEW', 'NONE', 'R0_no_page_evidence']);
  });
  it('a mock (placeholder) vision result is "not analysed", never "unreadable": price falls back to the archive', () => {
    const mock = { ...vision({ value_state: 'UNREADABLE', product_identity: 'UNCERTAIN' }, { verdict: 'INCONCLUSIVE' }), analysed: false };
    expect(decide(base({ vision: mock })).rule_id).toBe('R0_no_page_evidence');
    expect(decide(base({ attribute: 'feedback.avgRating', vision: mock })).rule_id).toBe('S4_screenshot_not_analysed');
  });
  it('screenshot from another day → manual, never compared', () => {
    const d = decide(base({ screenshot: { ...SHOT, ts: '2026-11-12T10:00:00Z', dateMatches: false } }));
    expect([d.classification, d.rule_id]).toEqual(['NEEDS_MANUAL_REVIEW', 'S0_screenshot_wrong_date']);
  });
  it('extracted value for the anomaly date unknown → manual', () => {
    const d = decide(base({ extractedAtDetection: undefined, extractedSource: undefined }));
    expect([d.classification, d.rule_id, d.comparison.extracted_source]).toEqual(['NEEDS_MANUAL_REVIEW', 'S5_extracted_unknown', 'unknown']);
  });
  it('NULL extracted and no value shown, but nothing explains the absence → manual (not every NULL is false)', () => {
    const d = decide(base({ extractedAtDetection: null, vision: vision({ value_state: 'ABSENT', visible_attribute_value: null, absence_evidence: null }) }));
    expect([d.classification, d.rule_id]).toEqual(['NEEDS_MANUAL_REVIEW', 'S7b_absent_unexplained']);
  });
  it('value extracted where the screenshot shows none (loyalty points) → TRUE, not every value is right', () => {
    const d = decide(base({ extractedAtDetection: '795€', vision: vision({ value_state: 'ABSENT', visible_attribute_value: null, out_of_stock_shown: true, out_of_stock_text: 'dauerhaft ausverkauft', other_values_that_could_be_confused: ['+795 myMediaMarkt-Punkte'] }) }));
    expect([d.classification, d.rule_id]).toEqual(['TRUE_ANOMALY', 'S10_extracted_not_displayed']);
  });
  it('loading, overlay and error pages → manual with retry', () => {
    expect(decide(base({ vision: vision({ page_loading_status: 'SPINNER_OR_SKELETON' }) })).rule_id).toBe('S3_not_loaded');
    expect(decide(base({ vision: vision({ overlay_hides_attribute: true }) })).retry_recommended).toBe(true);
    expect(decide(base({ vision: vision({ website_error: 'CAPTCHA' }) })).root_cause).toBe('WEBSITE_ERROR');
  });
  it('identity: docs_json only still allows a decision (needs approval); nothing at all → manual', () => {
    const d = decide(base({ identityVisionConfirmed: false, vision: vision({ product_identity: 'UNCERTAIN' }) }));
    expect([d.classification, d.eligibility]).toEqual(['FALSE_ANOMALY', 'APPROVAL']);
    const u = decide(base({ productIdentity: 'UNCERTAIN', identityVisionConfirmed: false, vision: vision({ product_identity: 'UNCERTAIN' }) }));
    expect(u.rule_id).toBe('S1_identity_unconfirmed');
  });
  it('screenshots A/C of another product do not block the anomaly-date comparison', () => {
    const d = decide(base({ vision: vision({}, { same_product_across_shots: 'NO' }, { A: { product_identity: 'MISMATCH' } }) }));
    expect(d.classification).toBe('FALSE_ANOMALY');
  });
  it('confidence: a clean same-crawl comparison with identity on the screenshot is auto-eligible; weaker sources need approval', () => {
    expect(decide(base({})).eligibility).toBe('AUTO');
    const hub = decide(base({ extractedSource: 'hub_evidence' }));
    expect([hub.classification, hub.eligibility]).toEqual(['FALSE_ANOMALY', 'APPROVAL']);
    const none = decide(base({ history: null }));
    expect(none.classification).toBe('FALSE_ANOMALY');   // missing history never forces manual review
  });
});

describe('value normalisation before comparison', () => {
  const p = (raw: unknown, c: string | null = null) => normalizeValue('price', raw, { currency: c });
  it('"€10,99" ≡ "10.99 EUR"', () => expect(compareValues('price', p('€10,99'), p('10.99 EUR'))).toBe('MATCH'));
  it('"10.990" ≡ "10.99" (trailing-zero decimal reading)', () => expect(compareValues('price', p('10.990'), p('10.99'))).toBe('MATCH'));
  it('"1.125€" is 1125, never 1.13 (German thousands separator)', () => {
    expect(normalizePrice('1.125€').amount).toBe(1125);
    expect(pricesEqual(normalizePrice('1.125€'), normalizePrice(1.13))).toBe(false);
  });
  it('unknown locale: "1.250 €" is read as 1250 and also matches 1250', () => expect(compareValues('price', p('1.250 €'), p(1250, 'EUR'))).toBe('MATCH'));
  it('known comma-decimal retailer: "1.250€" (1250) never matches "1,25 €" — a factor-1000 error stays a mismatch', () => {
    const de = (raw: unknown) => normalizeValue('price', raw, { currency: 'EUR', decimal: ',' });
    expect(compareValues('price', de('1.250€'), de('1,25 €'))).toBe('MISMATCH');
    expect(compareValues('price', de('1.250€'), de('1.250,00 €'))).toBe('MATCH');
    const d = decide(base({ retailer: 'Media-Markt-DE', decimal: ',', extractedAtDetection: '1.250€', vision: vision({ visible_attribute_value: '1,25 €' }) }));
    expect(d.classification).toBe('TRUE_ANOMALY');
  });
  it('known dot-decimal retailer: "10.990" is 10.99', () => {
    const us = (raw: unknown) => normalizeValue('price', raw, { currency: 'USD', decimal: '.' });
    expect(compareValues('price', us('10.990'), us('$10.99'))).toBe('MATCH');
    expect(compareValues('price', us('1,250'), us('$1.25'))).toBe('MISMATCH');
  });
  it('genuinely different prices are not equal', () => expect(compareValues('price', p('€10.99'), p('€10.89'))).toBe('MISMATCH'));
  it('currencies that conflict are not equal', () => expect(compareValues('price', p('10.99 USD'), p('10.99 EUR'))).toBe('MISMATCH'));
  it('"OUT OF STOCK" ≡ "OUT_OF_STOCK"; crawler null = in stock', () => {
    expect(compareValues('availability', normalizeValue('availability', 'OUT OF STOCK', { side: 'extracted' }), normalizeValue('availability', 'OUT_OF_STOCK', { side: 'screenshot' }))).toBe('MATCH');
    expect(normalizeValue('availability', null, { side: 'extracted' }).value).toBe('IN_STOCK');
    expect(normalizeValue('availability', 'Dieser Artikel ist dauerhaft ausverkauft', { side: 'extracted' }).value).toBe('OUT_OF_STOCK');
  });
  it('NULL, empty and "None" are absent; unparseable text is not', () => {
    expect([p(null).state, p('').state, p('None').state, p('Add to cart').state]).toEqual(['ABSENT', 'ABSENT', 'ABSENT', 'UNPARSEABLE']);
  });
  it('whitespace and formatting are ignored', () => expect(compareValues('price', p('  € 1 299,00 '), p('1299'))).toBe('MATCH'));
});

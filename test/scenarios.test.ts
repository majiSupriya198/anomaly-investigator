// The ten investigation scenarios from the earlier (price-v2) improvement brief, re-checked under compare-v3, plus the
// archive/availability evidence they rely on. These are fixtures (synthetic inputs), not queued Hub samples.
import { describe, expect, it } from 'vitest';
import { decide as decidePrice, type DecisionInput as PriceDecisionInput } from '../src/core/rules/decide.js';
import { parsePage } from '../src/core/evidence/page.js';
import { assessAvailability, normAvailability } from '../src/core/evidence/availability.js';
import type { VisionResult, VisionShotFinding } from '../src/integrations/vision.js';
import type { HistoryStats } from '../src/core/history.js';

const shot = (role: VisionShotFinding['role'], o: Partial<VisionShotFinding> = {}): VisionShotFinding => ({
  role, available: true, product_identity: 'MATCH', visible_product_name: 'X', visible_product_number: null,
  page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false,
  attribute_visibility: 'VISIBLE', visible_attribute_value: '€ 32,99', attribute_location: 'buy box', attribute_bbox: null,
  ...(o.attribute_visibility === 'NOT_VISIBLE' ? { value_state: 'ABSENT' as const } : o.attribute_visibility === 'UNCERTAIN' ? { value_state: 'UNREADABLE' as const } : {}),
  out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: [], observations: '', ...o,
});
const vision = (b: Partial<VisionShotFinding>, extra: Partial<VisionResult> = {}, a: Partial<VisionShotFinding> = {}): VisionResult => ({
  shots: [shot('A_previous_success', a), shot('anomaly_date', b), shot('C_latest', b)],
  layout_changed: false, legitimate_value_change: null, same_product_across_shots: 'YES', screenshot_comparison_summary: '', model_confidence: 'HIGH', verdict: 'CONCLUSIVE', ...extra,
});
const history = (o: Partial<HistoryStats> = {}): HistoryStats => ({
  rows: 11, real_crawls: 11, imputed_rows: 0, with_value: 1, null_or_empty: 10, zero: 0, success_pct: 9.1, distinct_values: [32.99],
  last_success_before_anchor: { ts: '2026-11-10T15:55:35.431Z', value: 32.99, screenshot_url: null }, first_failure_at_or_after: null, latest: null,
  stable_baseline_value: 32.99, baseline_reliability: 'UNRELIABLE', baseline_stability: 'STABLE', long_run_value: 32.99, last_value_change_before_failure: null, missing_days: 0, notes: ['Only 1 real crawls before first failure.'], ...o,
});

// Mirrors the Bol-NL archive of anomaly 7825eae4: the product's own offer is absent; a sibling variant is listed in stock.
const BOL_HTML = `<html><head><title>Stanley Aerolight Transit Thermosbeker | bol</title>
<script type="application/ld+json">{"@type":"ProductGroup","name":"Stanley Aerolight","hasVariant":[{"@type":"Product","productID":"9300000227583033","url":"https://www.bol.com/nl/nl/p/x/9300000227583033/","offers":{"@type":"Offer","price":"68.00","priceCurrency":"EUR","availability":"InStock"}}],"offers":{"@type":"AggregateOffer","lowPrice":"68.00"}}</script></head>
<body><a href="/nl/nl/p/stanley/9300000233593368/">link</a><h1>Stanley Aerolight Transit Thermosbeker 350 ml</h1>${'<p>Specificaties en productinformatie. </p>'.repeat(20)}
<div>Reviews Nog geen reviews Schrijf een review Niet leverbaar Stuur mij een bericht</div><div>Bekijk ook eens Castagnola Thermosbeker € 24,99</div></body></html>`;
const PN = '9300000233593368';
const bolPage = parsePage(BOL_HTML, { url: 'https://storage.googleapis.com/x/storage/Bol-NL/pages/2026/11/26/detail/a.html', status: 200, productNo: PN, oosPhrases: ['Niet leverbaar'] });
const bolHistory = [
  { ts: '2026-11-10T15:55:35.431Z', price_absent: false, oos: 'None' },
  { ts: '2026-11-26T15:46:34.534Z', price_absent: true, oos: 'Out Of Stock' },
  { ts: '2026-11-27T15:43:58.008Z', price_absent: true, oos: 'Out Of Stock' },
];
const bolAvail = (page = bolPage) => assessAvailability({ crawlerSameCrawl: 'Out Of Stock', docsJson: 'Out Of Stock', docsReextracted: false, page, history: bolHistory, firstFailureTs: '2026-11-26T15:46:34.534Z' });

const SHOT = { url: 'https://storage.googleapis.com/x/storage/Bol-NL/pages/2026/11/26/detail/a.jpg', ts: '2026-11-26T15:46:34.534Z', dateMatches: true };
const base = (o: Partial<PriceDecisionInput>): PriceDecisionInput => ({
  retailer: 'Bol-NL', attribute: 'extract.price', extractedAtDetection: null, extractedSource: 'dbx_same_crawl', productIdentity: 'MATCH', identityVisionConfirmed: false,
  identityBasis: [`product number ${PN} is in the crawled product URL`], history: history(), vision: null, currency: 'EUR',
  // A vision result implies the anomaly-date screenshot was analysed; archive-only cases have no screenshot analysis.
  screenshot: o.vision ? SHOT : null, ...o,
});

describe('archived page and availability evidence', () => {
  it('parses the Bol archive: product number present, no hero offer, sibling offer ignored, OOS phrase found', () => {
    expect(bolPage.page_state).toBe('OK');
    expect(bolPage.product_number_in_page).toBe(true);
    expect(bolPage.jsonld.hero_offer).toBeNull();
    expect(bolPage.jsonld.offers_for_other_products).toBe(1);
    expect(bolPage.oos_phrases_found[0].phrase).toBe('niet leverbaar');
  });
  it('detects block pages and empty pages', () => {
    expect(parsePage('<title>Access Denied</title><body>Please verify you are human</body>', { url: null, status: 200 }).page_state).toBe('BLOCKED');
    expect(parsePage('<body><div id=app></div></body>', { url: null, status: 200 }).page_state).toBe('EMPTY');
  });
  it('normalises crawler availability: null/"None" is "not flagged", never "in stock"', () => {
    expect([normAvailability('Out Of Stock'), normAvailability('None'), normAvailability(null), normAvailability('InStock')]).toEqual(['OUT_OF_STOCK', 'NOT_FLAGGED', 'NOT_FLAGGED', 'IN_STOCK']);
  });
  it('finds the price↔availability transition in history', () => {
    const a = bolAvail();
    expect(a.state).toBe('OUT_OF_STOCK');
    expect(a.strong_oos_sources).toBe(2);
    expect(a.price_lost_when_oos_started).toBe(true);
  });
  it('page text alone (weak) never establishes out of stock', () => {
    expect(assessAvailability({ crawlerSameCrawl: null, page: bolPage }).state).toBe('UNKNOWN');
  });
});

describe('the ten scenarios', () => {
  it('1. Bol-NL price missing because the product is out of stock → FALSE / LEGITIMATE_WEBSITE_STATE_CHANGE', () => {
    // Without vision: decided from the archive + crawler availability, capped for approval.
    const d = decidePrice(base({ availability: bolAvail(), page: bolPage, detector: { presence: 'absent' } }));
    expect([d.classification, d.root_cause, d.root_cause_detail, d.retailer_rule?.id]).toEqual(['FALSE_ANOMALY', 'LEGITIMATE_WEBSITE_STATE_CHANGE', 'OUT_OF_STOCK', 'Bol-NL.price.oos']);
    expect(d.confidence_score).toBeLessThanOrEqual(79);
    expect(d.eligibility).toBe('APPROVAL');
    expect(d.evidence_path).toBe('ARCHIVE');
    // With a conclusive screenshot showing OOS and no price, and identity on the screenshot: auto-eligible.
    const v = decidePrice(base({ identityVisionConfirmed: true, availability: bolAvail(), vision: vision({ attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, out_of_stock_shown: true, out_of_stock_text: 'Niet leverbaar' }) }));
    expect([v.classification, v.confidence, v.eligibility]).toEqual(['FALSE_ANOMALY', 'HIGH', 'AUTO']);
    expect(v.confidence_score).toBeGreaterThanOrEqual(90);
  });
  it('1b. archive only, retailer without a confirmed rule → manual review, rule question raised', () => {
    const d = decidePrice(base({ retailer: 'Unconfigured-XX', availability: bolAvail(), page: bolPage, detector: { presence: 'absent' } }));
    expect(d.classification).toBe('NEEDS_MANUAL_REVIEW');
    expect(d.open_questions).toEqual(['RETAILER_RULE_MISSING']);
  });
  it('1c. same retailer, but the anomaly-date screenshot shows out of stock and no price → FALSE (screenshot is the evidence)', () => {
    const d = decidePrice(base({ retailer: 'Unconfigured-XX', availability: bolAvail(), vision: vision({ attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, out_of_stock_shown: true, out_of_stock_text: 'Niet leverbaar' }) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'LEGITIMATE_WEBSITE_STATE_CHANGE']);
  });
  it('2. in stock, price visible, extracted NULL → TRUE / EXTRACTION_FAILURE', () => {
    const d = decidePrice(base({ identityVisionConfirmed: true, history: history({ baseline_reliability: 'RELIABLE', notes: [] }), vision: vision({}) }));
    expect([d.classification, d.root_cause, d.eligibility]).toEqual(['TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'AUTO']);
    const page = parsePage(BOL_HTML.replace('9300000227583033', PN).replace('9300000227583033', PN).replace('Niet leverbaar', ''), { url: null, status: 200, productNo: PN });
    const s = decidePrice(base({ page, availability: assessAvailability({ crawlerSameCrawl: null, page }) }));
    expect([s.classification, s.root_cause, s.rule_id, s.eligibility]).toEqual(['TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'N4_structured_price_not_extracted', 'APPROVAL']);
  });
  it('3. legitimate price change → FALSE / LEGITIMATE_VALUE_CHANGE', () => {
    const d = decidePrice(base({ identityVisionConfirmed: true, extractedAtDetection: '€ 29,99', vision: vision({ visible_attribute_value: '€ 29,99' }) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'LEGITIMATE_VALUE_CHANGE']);
  });
  it('4. availability changed but the retailer still shows the price, extraction NULL → TRUE', () => {
    const av = assessAvailability({ crawlerSameCrawl: 'Out Of Stock' });
    const d = decidePrice(base({ identityVisionConfirmed: true, availability: av, vision: vision({ out_of_stock_shown: true, out_of_stock_text: 'Niet leverbaar' }) }));
    expect([d.classification, d.root_cause]).toEqual(['TRUE_ANOMALY', 'EXTRACTION_FAILURE']);
  });
  it('5. page loading failure → manual review with retry, never a confirmed extraction failure', () => {
    const d = decidePrice(base({ vision: vision({ page_loading_status: 'SPINNER_OR_SKELETON', attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null }) }));
    expect([d.classification, d.root_cause, d.retry_recommended]).toEqual(['NEEDS_MANUAL_REVIEW', 'WEBSITE_LOADING_ISSUE', true]);
    const e = decidePrice(base({ page: parsePage('<body></body>', { url: null, status: 200 }) }));
    expect([e.classification, e.retry_recommended]).toEqual(['NEEDS_MANUAL_REVIEW', true]);
  });
  it('6. CAPTCHA / bot blocking → WEBSITE_ERROR with retry (vision and archive)', () => {
    expect(decidePrice(base({ vision: vision({ website_error: 'CAPTCHA', attribute_visibility: 'NOT_VISIBLE' }) })).root_cause).toBe('WEBSITE_ERROR');
    const d = decidePrice(base({ page: parsePage('<title>Pardon Our Interruption</title><body>' + 'x '.repeat(300) + '</body>', { url: null, status: 200 }) }));
    expect([d.classification, d.root_cause, d.retry_recommended]).toEqual(['NEEDS_MANUAL_REVIEW', 'WEBSITE_ERROR', true]);
  });
  it('7. lazy-loaded price (partially rendered) → LAZY_LOADING_ISSUE, retry', () => {
    const d = decidePrice(base({ vision: vision({ page_loading_status: 'PARTIAL', attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null }) }));
    expect([d.root_cause, d.retry_recommended]).toEqual(['LAZY_LOADING_ISSUE', true]);
  });
  it('8. attribute moved by a layout change, extraction still correct → FALSE / LAYOUT_CHANGE', () => {
    const d = decidePrice(base({ identityVisionConfirmed: true, extractedAtDetection: '€ 32,99', vision: vision({}, { layout_changed: true }) }));
    expect([d.classification, d.root_cause]).toEqual(['FALSE_ANOMALY', 'LAYOUT_CHANGE']);
  });
  it('9. product identity mismatch blocks any automated decision, even with clear OOS evidence', () => {
    const d = decidePrice(base({ productIdentity: 'MISMATCH', availability: bolAvail(), page: bolPage }));
    expect([d.classification, d.root_cause, d.eligibility]).toEqual(['NEEDS_MANUAL_REVIEW', 'PRODUCT_MISMATCH', 'NONE']);
  });
  it('10. history inconsistent with the anomaly-date screenshot → context only; the same-date match decides', () => {
    const shifted = history({ baseline_reliability: 'RELIABLE', baseline_stability: 'SHIFTED', notes: ['Baseline shifted: recent value 1125 differs from the long-run value 247.'] });
    const d = decidePrice(base({ identityVisionConfirmed: true, history: shifted, extractedAtDetection: '€ 32,99', vision: vision({}) }));
    expect(d.classification).toBe('FALSE_ANOMALY');
    expect(d.contradictory_evidence).toEqual([]);
    expect(d.supporting_evidence.join(' ')).toMatch(/Baseline shifted/);
  });
  it('missing history alone does not force manual review when current evidence is clear', () => {
    const d = decidePrice(base({ identityVisionConfirmed: true, history: null, extractedAtDetection: '€ 32,99', vision: vision({}) }));
    expect(d.classification).toBe('FALSE_ANOMALY');
    expect(d.evidence_completeness.history).toBe(false);
  });
  it('an unreadable screenshot is not evidence of a missing price', () => {
    const d = decidePrice(base({ vision: vision({ attribute_visibility: 'UNCERTAIN', visible_attribute_value: null }, { verdict: 'INCONCLUSIVE' }) }));
    expect(d.classification).toBe('NEEDS_MANUAL_REVIEW');
    expect(d.open_questions).toContain('ATTRIBUTE_VISIBILITY_UNKNOWN');
  });
});

describe('visibleText', async () => {
  const { visibleText } = await import('../src/core/evidence/page.js');
  it('strips tags whose quoted attributes contain ">"', () => {
    expect(visibleText('<div class="[&>button]:grow x">Niet leverbaar</div><!-- c -->')).toBe('Niet leverbaar');
  });
});

describe('baseline shift relevance', () => {
  it('a shifted price baseline does not count against a missing-price decision', () => {
    const shifted = history({ baseline_stability: 'SHIFTED', notes: ['Baseline shifted: recent value 13 differs from the long-run value 7.9.'] });
    const d = decidePrice(base({ history: shifted, availability: bolAvail(), page: bolPage, detector: { presence: 'absent' } }));
    expect(d.contradictory_evidence).toEqual([]);
    expect(d.classification).toBe('FALSE_ANOMALY');
  });
});

describe('anomaly-date evidence: screenshot and extracted value of the same crawl', async () => {
  const { anomalyDateEvidence } = await import('../src/agents/rootCause.js');
  const crawl = { date: '2026-11-26', screenshotUrl: 'https://storage.googleapis.com/b/storage/R/pages/2026/11/26/detail/x.jpg', archiveUrl: 'x.html' };
  const ctx = (o: any = {}) => ({ attribute: 'extract.price', anchor: '2026-11-26T15:46:34.534Z', crawl, anomaly: { issue_type: 'null-issues' }, evidence: { attribute_value: '2.69 $', presence: 'present' },
    docs: { gatherTimestamp: '2026-11-26T15:46:34.534Z' }, docs_extract: { price: '9,99 €' }, docs_feedback: {}, checks: { docs_reextracted_after_crawl: false }, ...o } as any);
  const row = (ts: string, price: string | null, shot: string | null = null) => ({ ts, extract_price: price, amount: null, parsed_price: null, oos: null, imputed: false, versions: 1, latest_version: null, screenshot_url: shot });
  const hist = (rows: any[]) => ({ rows, screenshots: { A: null, B: { url: 'first-failure.jpg', ts: '2026-11-10T00:00:00Z', value: null }, C: null } } as any);
  it('uses the Hub evidence screenshot and the same-day Databricks value, never the first-failure crawl', () => {
    const ad = anomalyDateEvidence(ctx(), hist([row('2026-11-10T15:00:00Z', null, 'first-failure.jpg'), row('2026-11-26T15:46:30.000Z', null)]));
    expect([ad.screenshot.url, ad.screenshot.source, ad.extracted.source, ad.extracted.value]).toEqual([crawl.screenshotUrl, 'hub_evidence', 'dbx_same_crawl', null]);
  });
  it('falls back to same-crawl docs_json, but not when it was re-extracted later', () => {
    expect(anomalyDateEvidence(ctx(), hist([])).extracted).toMatchObject({ source: 'docs_same_crawl', value: '9,99 €' });
    expect(anomalyDateEvidence(ctx({ checks: { docs_reextracted_after_crawl: true } }), hist([])).extracted).toMatchObject({ source: 'issue_type', value: null });
  });
  it('null-issues: the evidence value is what the detector saw on the page, never the crawler value', () => {
    const ad = anomalyDateEvidence(ctx({ docs: null, docs_extract: null }), null);
    expect([ad.extracted.source, ad.extracted.value]).toEqual(['issue_type', null]);
    const nn = anomalyDateEvidence(ctx({ docs: null, docs_extract: null, anomaly: { issue_type: 'non-null-issues' } }), null);
    expect([nn.extracted.source, nn.extracted.value]).toEqual(['hub_evidence', '2.69 $']);
  });
  it('evidence without a crawl link: only a screenshot from a crawl record of the same day is used', () => {
    const c = ctx({ crawl: null, anchor: '2026-11-26T20:00:00.000Z', docs: null, docs_extract: null });
    expect(anomalyDateEvidence(c, hist([row('2026-11-25T10:00:00Z', '1', 'prev.jpg')])).screenshot.url).toBeNull();
    expect(anomalyDateEvidence(c, hist([row('2026-11-26T10:00:00Z', '1', 'same.jpg')])).screenshot).toMatchObject({ url: 'same.jpg', source: 'history_row' });
  });
});

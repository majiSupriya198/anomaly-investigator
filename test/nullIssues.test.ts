// Null anomalies: reason parsing, when the second look runs, the NL decision rules, and the pipeline end to end.
// Evidence texts are taken from real Anomaly Hub samples (Lotus-TH 699fe0b7, Bol-FR-BE, Tesco, Target-US, Dollar-General-US).
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../src/integrations/gcs.js', async (orig) => {
  const real: any = await orig();
  return { ...real,
    fetchDocsJson: async (docsUrl: string) => ({ status: 200, raw: null, docs: { docsUrl, productNo: '50797223', extractProductNo: '50797223', productUrl: 'https://www.lotuss.com/th/product/50797223', name: 'Pepsi 1L',
      gatherTimestamp: '2026-12-19T06:00:00.000Z', extractTimestamp: '2026-12-19T06:00:00.000Z', extract: { promotionText: null, price: '20' }, parsed: {} } }),
    fetchImage: async () => ({ status: 200, data: await (await import('sharp')).default({ create: { width: 20, height: 20, channels: 3, background: '#fff' } }).jpeg().toBuffer() }),
    fetchArchiveHtml: async () => ({ status: 200, html: `<html><body>${'<p>Product information and delivery details for this item. </p>'.repeat(30)}<h6>Receive 0.29 Points / Order</h6></body></html>` }) };
});

import { decide, type DecisionInput } from '../src/core/rules/decide.js';
import { assessReason, evidenceExplanation, parseAiReason, parseExpectation, screenshotEvidence } from '../src/core/evidence/aiReason.js';
import { structuredValue, textInSource, textMarkup } from '../src/core/evidence/dom.js';
import { claimQuestion } from '../src/agents/reasonCheck.js';
import { readNumberIs } from '../src/agents/productId.js';
import { blankTail } from '../src/integrations/image.js';
import type { ClaimCheck, VisionResult, VisionShotFinding } from '../src/integrations/vision.js';
const { openDb } = await import('../src/server/db.js');
const { createApp } = await import('../src/server/app.js');
const { Worker } = await import('../src/server/queue.js');
const { StaticHistorySource } = await import('../src/agents/historySource.js');

const FAILED = { reasoning: 'Neither screenshot nor HTML analysis succeeded.', presence: 'uncertain', detected_via: 'none', attribute_value: null as any };
const LOYALTY = { reasoning: 'The value "Receive 0.29 Points / Order" is present as extractable text. | Direct evidence (yes): in an <h6> tag.', presence: 'present', detected_via: 'html', attribute_value: 'Receive 0.29 Points / Order' };
const ABSENT = { reasoning: 'No explicit "Ingredients" section or list of ingredients is found on the page. | Direct evidence (no)', presence: 'absent', detected_via: 'html', attribute_value: null as any };

const shot = (o: Partial<VisionShotFinding> = {}): VisionShotFinding => ({ role: 'anomaly_date', available: true, product_identity: 'MATCH', visible_product_name: 'X', visible_product_number: null,
  page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false, attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, attribute_location: null, attribute_bbox: null,
  value_state: 'ABSENT', absence_evidence: null, availability_shown: 'IN_STOCK', out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: [], observations: '', ...o });
const shown = (v: string, o: Partial<VisionShotFinding> = {}) => shot({ value_state: 'DISPLAYED', attribute_visibility: 'VISIBLE', visible_attribute_value: v, ...o });
const vis = (s: VisionShotFinding): VisionResult => ({ shots: [s], layout_changed: null, legitimate_value_change: null, same_product_across_shots: 'UNCERTAIN', screenshot_comparison_summary: '', model_confidence: 'HIGH', verdict: s.value_state === 'UNREADABLE' ? 'INCONCLUSIVE' : 'CONCLUSIVE' });
const check = (o: Partial<ClaimCheck> = {}): ClaimCheck => ({ claimed_text_visible: 'NOT_ASKED', visible_text: null, text_role: 'NOT_FOUND', rule_applied: null, value_elsewhere: null, collapsed_section: null, page_complete: true, explanation: 'Nothing found.', ...o });
const run = (attribute: string, s: VisionShotFinding, ev: any, c: ClaimCheck | null, o: Partial<DecisionInput> = {}, src: { inSource?: boolean | null; structured?: string | null } = {}) => decide({
  retailer: 'Any-XX', attribute, extractedAtDetection: null, extractedSource: 'docs_same_crawl', productIdentity: 'MATCH', history: null, vision: vis(s), screenshotCoverage: 'full',
  screenshot: { url: 'https://x/a.jpg', ts: '2026-12-19T06:00:00Z', dateMatches: true },
  nullCase: { reason: parseAiReason(ev), check: c, claimedInSource: src.inSource ?? null, structuredValue: src.structured ?? null }, ...o });
const verdict = (d: ReturnType<typeof decide>) => [d.classification, d.rule_id];

describe('AI-detected reason', () => {
  it('turns the detector\'s explanation into a claim', () => {
    expect(parseAiReason(FAILED).claim).toBe('NO_ANALYSIS');
    expect(parseAiReason(LOYALTY)).toMatchObject({ claim: 'VALUE_ON_PAGE', claimed_value: 'Receive 0.29 Points / Order' });
    expect(parseAiReason(ABSENT)).toMatchObject({ claim: 'NOT_ON_PAGE', claimed_value: null });
    expect(parseAiReason({ ...ABSENT, attribute_value: 'None' }).claimed_value).toBeNull();
    expect(parseAiReason({ reasoning: 'The main product is marked as "En rupture de stock" (Out of stock) and no price is displayed. | R2', presence: 'absent' }).claim).toBe('OUT_OF_STOCK');
    expect(parseAiReason({ reasoning: 'No price is shown although the product is not out of stock.', presence: 'absent' }).claim).toBe('NOT_ON_PAGE');
    expect(parseAiReason({ reasoning: 'The provided Markdown content is empty, so no product description can be found.', presence: 'absent' }).claim).toBe('RENDERING_ISSUE');
    expect(parseAiReason({ reasoning: 'No description is visible. The content areas are greyed out.', presence: 'absent' }).claim).toBe('RENDERING_ISSUE');
    expect(parseAiReason({}).claim).toBe('NO_ANALYSIS');
  });
  // Real ASDA samples of anomaly acf2cc72 (extract.bulletPoints).
  const COOKIE = { reasoning: 'The bullet points are found under the "Features" heading within the "Description" section. | Direct evidence (yes): visible. | Rule compliance (yes): The bullet points are located within the \'Description\' section under the \'Features\' heading, as required by R1. They are formatted as a list with distinct line breaks, complying with R2. | Main product (yes)', presence: 'present', attribute_value: '["Rich & Chocolatey.", "Just Add Butter and Water."]' };
  const AVEENO = { reasoning: 'The markdown content does not contain any sections formatted as bullet points according to the provided rules. The "Features" section, while present, contains a single continuous paragraph rather than a list with distinct items and markers. | Direct evidence (no)', presence: 'absent', attribute_value: null as any };
  it('reads what the detector expects: where the value belongs and what counts', () => {
    expect(parseExpectation(COOKIE.reasoning).expected_in).toEqual(['Features', 'Description']);
    expect(parseExpectation(COOKIE.reasoning).expectation).toMatch(/^The bullet points are located.*formatted as a list/);
    expect(parseExpectation(AVEENO.reasoning).expected_in).toEqual(['Features']);
    expect(parseExpectation(AVEENO.reasoning).expectation).toMatch(/rather than a list/);
    expect(parseExpectation(FAILED.reasoning)).toEqual({ expected_in: [], expectation: null });
  });
  it('reads list or paragraph from the page source, and flags a detector that contradicts it (ASDA cookie mix)', () => {
    const t = 'Rich & Chocolatey. Just Add Butter and Water. Packed with milk and white chocolate chunks.';
    expect(textMarkup(`<div><p>Features</p><p class="x">Rich &amp; Chocolatey. Just Add Butter and Water. Packed with milk and white chocolate chunks.</p></div>`, t)).toBe('PARAGRAPH');
    expect(textMarkup('<ul><li>Rich &amp; Chocolatey.</li><li><span>Just Add Butter and Water.</span></li><li>Packed with milk and white chocolate chunks.</li></ul>', t)).toBe('LIST');
    expect(textMarkup('<ul><li><b>Suitable for people with sensitive skin</b></li></ul>', 'Suitable for people with sensitive skin')).toBe('LIST');
    expect(textMarkup(`<script>{"features":["${t}"]}</script><p>Other</p>`, t)).toBeNull();
    const d = (ev: any, m: 'LIST' | 'PARAGRAPH') => { const x = run('extract.bulletPoints', shown(t), ev, null, { nullCase: { reason: parseAiReason(ev), check: null, claimedInSource: null, structuredValue: null, listMarkup: m } }); return verdict(x); };
    expect(textMarkup(`<p>• Rich &amp; Chocolatey. • Just Add Butter and Water. • Packed with milk and white chocolate chunks.</p>`, t)).toBe('MARKED');
    expect(textMarkup(`<p>- Rich &amp; Chocolatey. - Just Add Butter and Water. - Packed with milk and white chocolate chunks.</p>`, t)).toBe('MARKED');
    expect(textMarkup(`<p>Rich &amp; Chocolatey - Just Add Butter and Water. Packed with milk and white chocolate chunks.</p>`, t)).toBe('PARAGRAPH'); // one ordinary dash
    expect(textMarkup(`<p>Rich &amp; Chocolatey.</p><p>Just Add Butter and Water.</p><p>Packed with milk and white chocolate chunks.</p>`, t)).toBe('LINES');
    // Team rule: no bullet marker, no bullet points, even when the detector calls the paragraph a list.
    expect(d(COOKIE, 'PARAGRAPH')).toEqual(['FALSE_ANOMALY', 'NL13_no_bullet_markers']);
    expect(d(AVEENO, 'PARAGRAPH')).toEqual(['FALSE_ANOMALY', 'NL13_no_bullet_markers']);
    expect(assessReason(parseAiReason(COOKIE), { classification: 'FALSE_ANOMALY', rule_id: 'NL13_no_bullet_markers' }, shown(t), null, 'bullet points')).toMatchObject({ status: 'NOT_SUPPORTED', explanation: expect.stringMatching(/no bullet markers/) });
    expect(d(COOKIE, 'LIST')).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
  });
  it('applies the expectation to the decision (ASDA)', () => {
    const cookie = shown('Rich & Chocolatey. Just Add Butter and Water.'), para = shown('Aveeno cream delivers lasting hydration for normal to dry skin and keeps it soft.');
    expect(claimQuestion(parseAiReason(COOKIE), cookie, 'extract.bulletPoints').ask).toBe(false);            // same text found twice
    expect(claimQuestion(parseAiReason(COOKIE), para, 'extract.bulletPoints').ask).toBe(true);               // different text
    expect(verdict(run('extract.bulletPoints', cookie, COOKIE, null))).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
    const no = { claimed_text_visible: 'YES' as const, meets_expectation: 'NO' as const, expectation_note: 'A list was expected; "Features" holds one paragraph' };
    expect(verdict(run('extract.bulletPoints', para, AVEENO, check({ ...no, text_role: 'EXCLUDED_BY_RULE', rule_applied: 'a paragraph is not a bullet list' })))).toEqual(['FALSE_ANOMALY', 'NL2_text_not_attribute']);
    expect(verdict(run('extract.bulletPoints', shot({ absence_evidence: 'no bullet list' }), AVEENO, check({ ...no, claimed_text_visible: 'NOT_ASKED', text_role: 'NOT_FOUND', value_elsewhere: '100% Natural Fragrance. Cruelty Free.' })))).toEqual(['FALSE_ANOMALY', 'NL2_text_not_attribute']);
    expect(verdict(run('extract.bulletPoints', para, AVEENO, check({ ...no, text_role: 'ATTRIBUTE_VALUE' })))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL12_meaning_disputed']);
  });
  it('asks for a second look only when it can change the result', () => {
    const q = (ev: any, s: VisionShotFinding | undefined, a = 'extract.promotionText') => claimQuestion(parseAiReason(ev), s, a);
    expect(q(LOYALTY, shot({ absence_evidence: 'no product promotion shown' }))).toMatchObject({ ask: true, candidate: 'Receive 0.29 Points / Order' });
    expect(q({ ...LOYALTY, attribute_value: '-25% off this week only' }, shown('-25% off this week only')).ask).toBe(false); // both found it
    expect(q(ABSENT, shown('-25%'))).toMatchObject({ ask: true, candidate: '-25%' });        // about to call it true
    expect(q(ABSENT, shot({ absence_evidence: 'no product promotion shown' })).ask).toBe(false);
    expect(q(ABSENT, shot({ absence_evidence: 'no section' }), 'extract.ingredients').ask).toBe(true); // could be in a closed section
    expect(q(FAILED, shot({ page_loading_status: 'PARTIAL' })).ask).toBe(false);
    expect(q(FAILED, shown('NO'), 'extract.video').ask).toBe(false);
    expect(q(FAILED, undefined).ask).toBe(false);
  });
});

describe('null decisions', () => {
  it('1. genuinely absent → false, for approval only', () => {
    const d = run('extract.ingredients', shot({ absence_evidence: 'No ingredients section is present' }), ABSENT, check());
    expect(verdict(d)).toEqual(['FALSE_ANOMALY', 'NL10_absent_on_page']);
    expect(d.eligibility).toBe('APPROVAL');
    expect(d.confidence_score).toBeLessThanOrEqual(79);
    expect(d.reason).toMatch(/ingredients.*No ingredients section is present/);
  });
  it('2. clearly visible → true, and a second look can confirm or stop it', () => {
    expect(verdict(run('extract.netQuantity', shown('30 - 0.9 OZ (26g) PACKS'), FAILED, check({ claimed_text_visible: 'YES', text_role: 'ATTRIBUTE_VALUE' })))).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
    expect(verdict(run('extract.netQuantity', shown('150 ml'), ABSENT, check({ claimed_text_visible: 'YES', text_role: 'DIFFERENT_ATTRIBUTE', rule_applied: 'bottle capacity' })))).toEqual(['FALSE_ANOMALY', 'NL2_text_not_attribute']);
    expect(verdict(run('extract.netQuantity', shown('150 ml'), ABSENT, check({ claimed_text_visible: 'NO' })))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL6_readings_disagree']);
  });
  it('3. out of stock and the page says so → false', () => {
    const ev = { reasoning: 'The main product is out of stock and no price is displayed. | R2', presence: 'absent' };
    const s = shot({ absence_evidence: 'En rupture de stock', out_of_stock_shown: true, out_of_stock_text: 'En rupture de stock', availability_shown: 'OUT_OF_STOCK' });
    const d = run('extract.price', s, ev, null);
    expect(verdict(d)).toEqual(['FALSE_ANOMALY', 'S7_absent_confirmed']);
    expect(assessReason(parseAiReason(ev), d, s, null, 'price').status).toBe('SUPPORTED');
  });
  it('3b. team policy: no price on a fully loaded page → false; page not loaded or any doubt → manual', () => {
    expect(verdict(run('extract.price', shot(), ABSENT, check()))).toEqual(['FALSE_ANOMALY', 'NL10_absent_on_page']);
    expect(run('extract.price', shot(), ABSENT, check({ page_complete: false })).classification).toBe('NEEDS_MANUAL_REVIEW');
    expect(run('extract.price', shot(), ABSENT, check({ value_elsewhere: '£5.00' })).classification).toBe('NEEDS_MANUAL_REVIEW');
    expect(run('extract.price', shot(), ABSENT, null).classification).toBe('NEEDS_MANUAL_REVIEW');   // no second look
    expect(run('extract.price', shot({ page_loading_status: 'PARTIAL' }), ABSENT, null).classification).toBe('NEEDS_MANUAL_REVIEW');
  });
  it('4. wrong AI reason: the claimed promotion is a loyalty offer → false, reason not supported', () => {
    const c = check({ claimed_text_visible: 'YES', visible_text: 'Receive 0.29 Points / Order', text_role: 'EXCLUDED_BY_RULE', rule_applied: 'Loyalty-program benefits are not product promotions' });
    const s = shot({ absence_evidence: 'no product promotion shown' });
    const d = run('extract.promotionText', s, LOYALTY, c, {}, { inSource: true });
    expect(verdict(d)).toEqual(['FALSE_ANOMALY', 'NL2_text_not_attribute']);
    expect(d.eligibility).toBe('APPROVAL');
    const a = assessReason(parseAiReason(LOYALTY), d, s, c, 'promotion text');
    expect(a.status).toBe('NOT_SUPPORTED');
    expect(d.reason).toMatch(/0\.29 Points.*Loyalty-program/);
    expect(a.explanation).toMatch(/team rules do not support/);
  });
  it('4b. the AI reason never makes a sample true on its own', () => {
    const s = shot({ absence_evidence: 'no product promotion shown' });
    expect(run('extract.promotionText', s, LOYALTY, check({ claimed_text_visible: 'NO' })).classification).toBe('FALSE_ANOMALY');
    const none = run('extract.promotionText', s, LOYALTY, null);                                       // no second look possible
    expect([none.classification, none.eligibility]).toEqual(['FALSE_ANOMALY', 'APPROVAL']);
  });
  it('4c. AI reason confirmed only by the second look: true when the first reading could not tell, manual when it disagreed', () => {
    const c = check({ claimed_text_visible: 'YES', visible_text: '-25%', text_role: 'ATTRIBUTE_VALUE' });
    expect(verdict(run('extract.promotionText', shot({ value_state: 'UNREADABLE' }), { ...LOYALTY, attribute_value: '-25%' }, c, {}, { inSource: true }))).toEqual(['TRUE_ANOMALY', 'NL3_claim_confirmed']);
    expect(verdict(run('extract.promotionText', shot({ absence_evidence: 'none' }), { ...LOYALTY, attribute_value: '-25%' }, c, {}, { inSource: true }))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL6_readings_disagree']);
  });
  it('5. ambiguous evidence → manual, with the specific reason', () => {
    const s = shot({ absence_evidence: 'No ingredients section' });
    expect(verdict(run('extract.ingredients', s, ABSENT, check({ collapsed_section: 'Label info' })))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL7_section_closed']);
    expect(verdict(run('extract.bulletPoints', shot({ absence_evidence: 'The accordion section "About this product" is collapsed' }), ABSENT, check()))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL7_section_closed']);
    expect(verdict(run('extract.ingredients', s, ABSENT, check(), { screenshotCoverage: 'partial' }))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL9_page_not_fully_seen']);
    expect(verdict(run('extract.ingredients', s, ABSENT, check({ page_complete: false })))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL9_page_not_fully_seen']);
    expect(verdict(run('extract.brand', s, ABSENT, check(), {}, { structured: 'BIO+' }))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL8_value_in_structured_data']);
    expect(verdict(run('extract.ingredients', s, ABSENT, check({ value_elsewhere: 'Water, sugar' })))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL6_readings_disagree']);
    expect(run('extract.ingredients', shot({ page_loading_status: 'PARTIAL' }), ABSENT, null).rule_id).toBe('S3_not_loaded');
    expect(run('extract.ingredients', shot({ website_error: 'ACCESS_DENIED' }), ABSENT, null).rule_id).toBe('S2_website_error');
  });
  it('text in a closed section that the page source confirms was missed → true', () => {
    const ev = { ...LOYALTY, attribute_value: 'Water, sugar, salt' };
    expect(verdict(run('extract.ingredients', shot(), ev, check({ claimed_text_visible: 'NO', collapsed_section: 'Ingredients' }), {}, { inSource: true }))).toEqual(['TRUE_ANOMALY', 'NL4_value_in_closed_section']);
    expect(verdict(run('extract.ingredients', shot(), ev, check({ claimed_text_visible: 'NO' }), {}, { inSource: true }))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL5_only_in_source']);
  });
  it('a page that is still loading proves nothing, even when marked as loaded (Home-Depot, Canadian-Tire)', () => {
    expect(verdict(run('extract.price', shot({ absence_evidence: 'The price area shows placeholder skeleton loading blocks' }), FAILED, null))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL9_page_not_fully_seen']);
    expect(verdict(run('extract.description', shot({ absence_evidence: 'No description section' }), { reasoning: 'The provided Markdown content is empty.', presence: 'absent' }, check()))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL9_page_not_fully_seen']);
  });
  it('a vague or self-contradicting second look does not overrule a visible value (Meijer)', () => {
    const c = { claimed_text_visible: 'YES' as const, text_role: 'DIFFERENT_ATTRIBUTE' as const };
    expect(verdict(run('extract.netQuantity', shown('27 OZ'), FAILED, check({ ...c, value_elsewhere: '27 oz' })))).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
    expect(verdict(run('extract.netQuantity', shown('27 OZ'), FAILED, check(c)))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL6_readings_disagree']);
    expect(verdict(run('extract.pricePerUnit', shown('$0.07/fl oz'), FAILED, check({ claimed_text_visible: 'YES', text_role: 'OTHER_PRODUCT' })))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL6_readings_disagree']);
    expect(verdict(run('extract.pricePerUnit', shown('$0.07/fl oz'), ABSENT, check({ claimed_text_visible: 'YES', text_role: 'OTHER_PRODUCT' })))).toEqual(['FALSE_ANOMALY', 'NL2_text_not_attribute']);
  });
  it('the detector saw the same text and rejected it → manual, a definition question (Auchan baby bottle)', () => {
    expect(verdict(run('extract.netQuantity', shown('150 ml'), { reasoning: 'The value "150 ml" is the capacity of the bottle, not the net quantity. | R4', presence: 'absent', attribute_value: '150 ml' }, check({ claimed_text_visible: 'YES', text_role: 'ATTRIBUTE_VALUE' })))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL12_meaning_disputed']);
    // The second look rejects it too: two against one → false.
    expect(verdict(run('extract.netQuantity', shown('150 ml'), { reasoning: 'The value "150 ml" is the capacity of the bottle, not the net quantity. | R4', presence: 'absent', attribute_value: '150 ml' }, check({ claimed_text_visible: 'YES', text_role: 'EXCLUDED_BY_RULE' })))).toEqual(['FALSE_ANOMALY', 'NL2_text_not_attribute']);
  });
  it('a screenshot that is mostly blank is an unfinished page (Coles)', async () => {
    const sharp = (await import('sharp')).default;
    const page = (contentRows: number) => sharp({ create: { width: 300, height: 2000, channels: 3, background: '#fff' } })
      .composite([{ input: { create: { width: 120, height: contentRows, channels: 3, background: '#333' } }, left: 40, top: 0 }]).jpeg().toBuffer();
    expect(await blankTail(await page(500))).toBeCloseTo(0.75, 1);
    expect(await blankTail(await page(1990))).toBeLessThan(0.05);
    const nc = (blankTail: number) => ({ nullCase: { reason: parseAiReason(ABSENT), check: check(), claimedInSource: null, structuredValue: null, blankTail } });
    const s = shot({ absence_evidence: 'No bullet points are displayed' });
    expect(verdict(run('extract.bulletPoints', s, ABSENT, null, nc(0.7)))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL9_page_not_fully_seen']);
    expect(verdict(run('extract.bulletPoints', s, ABSENT, null, nc(0.1)))).toEqual(['FALSE_ANOMALY', 'NL10_absent_on_page']);
  });
  it('text in the page source under a closed section is a missed value, even when the second look says "excluded, not visible" (Instacart-Publix)', () => {
    const ev = { ...LOYALTY, attribute_value: 'SOUR PATCH KIDS Extreme Sour packs more mischief into each bite' };
    expect(verdict(run('extract.description', shot({ absence_evidence: 'No description section' }), ev, check({ claimed_text_visible: 'YES', text_role: 'EXCLUDED_BY_RULE', meets_expectation: 'NO', collapsed_section: 'Details' }), {}, { inSource: true }))).toEqual(['TRUE_ANOMALY', 'NL4_value_in_closed_section']);
  });
  it('a brand that the second look and the structured data both name was missed (Instacart)', () => {
    const ev = { ...LOYALTY, attribute_value: 'Yoplait' }, c = check({ claimed_text_visible: 'YES', visible_text: 'Yoplait', text_role: 'ATTRIBUTE_VALUE', meets_expectation: 'YES' });
    expect(verdict(run('extract.brand', shot(), ev, c, {}, { inSource: true, structured: 'Yoplait' }))).toEqual(['TRUE_ANOMALY', 'NL3_claim_confirmed']);
    expect(verdict(run('extract.brand', shot(), ev, c, {}, { inSource: true, structured: 'General Mills' }))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL6_readings_disagree']);
  });
  it('reads capitalised and Portuguese / Spanish units (Smiths, Amazon-BR)', () => {
    const c = check({ claimed_text_visible: 'YES', text_role: 'ATTRIBUTE_VALUE' });
    for (const v of ['64 Fluid Ounce', '1 Quilogramas', '500 gramas', '2 Kilogramos']) expect(verdict(run('extract.netQuantity', shown(v), FAILED, c))).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
  });
  it('does not mistake "not rendered as a list" for an unfinished page (Sainsburys)', () => {
    const s = shot({ absence_evidence: 'Shown as a paragraph; the bullet points are not rendered as a separate list' });
    expect(verdict(run('extract.bulletPoints', s, ABSENT, check()))).toEqual(['FALSE_ANOMALY', 'NL10_absent_on_page']);
    expect(verdict(run('extract.bulletPoints', shot({ absence_evidence: 'The section is not rendered yet' }), ABSENT, check()))).toEqual(['NEEDS_MANUAL_REVIEW', 'NL9_page_not_fully_seen']);
  });
  it('is never eligible for automatic submission', () => {
    const d = run('extract.netQuantity', shown('500 g'), FAILED, check({ claimed_text_visible: 'YES', text_role: 'ATTRIBUTE_VALUE' }), { identityVisionConfirmed: true });
    expect(d.confidence_score).toBeGreaterThanOrEqual(80);
    expect(d.eligibility).toBe('APPROVAL');
  });
  it('a "no" reading and zero reviews are not missed values', () => {
    expect(verdict(run('extract.hasRichContent', shown('NO'), ABSENT, null))).toEqual(['FALSE_ANOMALY', 'NL1_flag_not_shown']);
    expect(verdict(run('extract.hasRichContent', shown('YES'), ABSENT, null))).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
    expect(run('extract.hasRichContent', shown('NO'), ABSENT, null, { screenshotCoverage: 'partial' }).classification).toBe('NEEDS_MANUAL_REVIEW');
    expect(verdict(run('feedback.avgRating', shown('(0)'), ABSENT, check()))).toEqual(['FALSE_ANOMALY', 'NL11_no_reviews_yet']);
  });
});

describe('non-null decisions are untouched', () => {
  it('gives the same result with the null rules present but no null case', () => {
    const nn = (a: string, s: VisionShotFinding, v: unknown) => verdict(run(a, s, FAILED, null, { extractedAtDetection: v, nullCase: null }));
    expect(nn('extract.price', shown('£5.00'), '£5.00')).toEqual(['FALSE_ANOMALY', 'S6_match']);
    expect(nn('extract.price', shown('£5.00'), '£6.00')).toEqual(['TRUE_ANOMALY', 'S9_value_mismatch']);
    expect(nn('extract.price', shown('£5.00'), null)).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
    expect(nn('extract.video', shown('NO'), null)).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
  });
});

describe('page source and product codes', () => {
  it('finds a claimed text and the product\'s own structured value', () => {
    expect(textInSource('<h6>Receive  0.29 Points / Order</h6>', 'Receive 0.29 Points / Order')).toBe(true);
    expect(textInSource('<h6>1500 ml</h6>', '150 ml')).toBe(false);
    const ld = (o: object) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
    expect(structuredValue(ld({ '@graph': [{ '@type': 'Product', brand: { name: 'BIO+' } }] }), 'extract.brand')).toBe('BIO+');
    expect(structuredValue(ld({ '@type': 'ItemList', itemListElement: [{ '@type': 'Product', brand: 'Other' }] }), 'extract.brand')).toBeNull();
    expect(structuredValue(ld({ '@type': 'Product', brand: 'X' }), 'extract.ingredients')).toBeNull();
  });
  it('recognises other codes of the same product', () => {
    expect(readNumberIs('84215100', 'A-87871350_84215100', null)).toBe('SAME');
    expect(readNumberIs('5713795274727', '0711a257-3ea7', '5713795274727')).toBe('SAME');
    expect(readNumberIs('300ml', '10896066', null)).toBe('NOT_A_CODE');
    expect(readNumberIs('24 x 500ml (CTN)', '12715192', null)).toBe('NOT_A_CODE');
    expect(readNumberIs('A-87871350_A-84215100', 'A-87871350_84215100', null)).toBe('SAME');
    expect(readNumberIs('B0DGFG1HRY', 'B0DGFDLSJ7', null)).toBe('OTHER');
    expect(readNumberIs('99999999', '10896066', null)).toBe('OTHER');
  });
});

describe('null anomalies end to end', () => {
  const A = '00000000-0000-0000-0000-000000000001', O = '00000000-0000-0000-0000-0000000000aa';
  const url = `https://storage.googleapis.com/b/storage/Lotus-TH/pages/2026/12/19/detail/${'a'.repeat(40)}.jpg`;
  const silent = { info() {}, warn() {}, error() {} } as any;
  async function go(issue_type: string) {
    const hub = { getAnomaly: async () => ({ id: A, retailer: 'Lotus-TH', attribute: 'extract.promotionText', page_type: 'detail', issue_type, verdict: 'TRUE_ANOMALY', review_status: null }),
      getOccurrences: async () => [{ id: O, anomaly_id: A, occurred_at: '2026-12-20T08:00:00', verdict: null, evidence_with_reasoning: JSON.stringify([{ url, ...LOYALTY }]) }], listAnomalies: async () => ({ items: [], total: 0 }) };
    const seen: any = { claims: [], blind: [] };
    const vision = { name: 'fake', compare: async (r: any) => { seen.blind.push(JSON.stringify({ ...r, shots: undefined })); return vis(shot({ absence_evidence: 'no product promotion shown' })); },
      checkClaim: async (r: any) => { seen.claims.push(r); return check({ claimed_text_visible: 'YES', visible_text: 'Receive 0.29 Points / Order', text_role: 'EXCLUDED_BY_RULE', rule_applied: 'Loyalty offers are not promotions' }); } };
    const db = openDb(':memory:'), history = new StaticHistorySource({});
    const worker = new Worker(db, { hub, history, vision, today: '2026-12-22', cropDir: () => '/tmp/ai-null-crops', gcs: false } as any, 1, silent);
    const app = createApp({ db, hub: hub as any, history, today: () => '2026-12-22', log: silent });
    const { body } = await request(app).post('/api/investigations').send({ anomalyId: A, occurrenceId: O, evidenceIndex: 0 });
    for (let i = 0; i < 100; i++) { worker.tick(); await new Promise((r) => setTimeout(r, 15)); if (!worker.busy) break; }
    return { app, id: body.id, seen };
  }
  it('checks the reason after the blind reading and reports it everywhere', async () => {
    const { app, id, seen } = await go('null-issues');
    expect(seen.blind.join()).not.toContain('0.29');                          // the first reading never sees the claim
    expect(seen.claims).toHaveLength(1);
    expect(seen.claims[0]).toMatchObject({ candidate: 'Receive 0.29 Points / Order', detectorNotes: LOYALTY.reasoning });
    const inv = (await request(app).get(`/api/investigations/${id}`)).body;
    expect(inv).toMatchObject({ status: 'COMPLETED', classification: 'FALSE_ANOMALY', rule_id: 'NL2_text_not_attribute' });
    expect(inv.reason_check).toMatchObject({ claimed_in_source: true, assessment: { status: 'NOT_SUPPORTED' } });
    expect(inv.hub_action.status).toBe('RECOMMENDED');                        // shadow: nothing is sent
    const row = (await request(app).get('/api/investigations?issue_type=null-issues')).body.items[0];
    expect(row).toMatchObject({ ai_reason_status: 'NOT_SUPPORTED', ai_reason: LOYALTY.reasoning });
    expect(row.explanation).toMatch(/Loyalty offers are not promotions/);
    const csv = (await request(app).get('/api/report.csv')).text;
    for (const h of ['Anomaly Type', 'AI-Detected Reason', 'Detection Expectation', 'AI Reason Check', 'Screenshot Evidence', 'Evidence-Based Explanation', 'Manual Review Required']) expect(csv.split('\r\n')[0]).toContain(h);
    expect(csv).toContain(',Null,'); expect(csv).toContain(',Not supported,');
    const shots = (await request(app).get(`/api/investigations/${id}/screenshots`)).body;
    expect(JSON.stringify(shots)).not.toContain('/tmp/');                     // local paths stay on the server
  });
  it('non-null samples skip the reason check', async () => {
    const { app, id, seen } = await go('non-null-issues');
    expect(seen.claims).toHaveLength(0);
    const inv = (await request(app).get(`/api/investigations/${id}`)).body;
    expect(inv.reason_check).toBeNull();
    const agents = (await request(app).get(`/api/investigations/${id}/agent-results`)).body.results.map((x: any) => x.agent);
    expect(agents).not.toContain('reason_check');
    expect(evidenceExplanation({ decision: inv.decision })).toBe(inv.decision.reason);
    expect(screenshotEvidence(null)).toBe('');
  });
});

// compare-v4: the attributes added beyond price / availability / rating / count, the absence guard for values that often
// live only in the page source, the DOM path, and the team false-positive rules that decide outcomes.
// All vision outputs and HTML pages are fixtures: no model or network call.
import { describe, expect, it } from 'vitest';
import { decide, type DecisionInput } from '../src/core/rules/decide.js';
import { ATTRIBUTE_SPECS, attributeSpec, compareValues, normalizeValue, sellerTypeOf } from '../src/core/compare/values.js';
import { domEvidence } from '../src/core/evidence/dom.js';
import { guidanceFor } from '../src/core/config/guidance.js';
import { normAttr } from '../src/agents/investigation.js';
import { promptParts, type VisionResult, type VisionShotFinding } from '../src/integrations/vision.js';

const finding = (o: Partial<VisionShotFinding> = {}): VisionShotFinding => ({
  role: 'anomaly_date', available: true, product_identity: 'MATCH', visible_product_name: 'X', visible_product_number: '123',
  page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false,
  attribute_visibility: 'VISIBLE', visible_attribute_value: null, attribute_location: null, attribute_bbox: null,
  value_state: 'DISPLAYED', absence_evidence: null, availability_shown: 'IN_STOCK',
  out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: [], observations: '', ...o,
});
const vision = (o: Partial<VisionShotFinding>): VisionResult => ({ shots: [finding(o)], layout_changed: false, legitimate_value_change: null, same_product_across_shots: 'YES', screenshot_comparison_summary: '', model_confidence: 'HIGH', verdict: 'CONCLUSIVE' });
const absent = (evidence: string | null = null) => vision({ value_state: 'ABSENT', attribute_visibility: 'NOT_VISIBLE', absence_evidence: evidence });
const shows = (v: string) => vision({ visible_attribute_value: v });
const base = (attribute: string, extracted: unknown, v: VisionResult | null, o: Partial<DecisionInput> = {}): DecisionInput => ({
  retailer: 'Amazon-DE', attribute, currency: 'EUR', decimal: ',', anomaly: { id: 'a', productNo: '123', ts: '2026-12-06T08:00:00Z' },
  extractedAtDetection: extracted, extractedSource: 'docs_same_crawl', screenshot: { url: 'u', ts: '2026-12-06T08:00:00Z', dateMatches: true },
  productIdentity: 'MATCH', identityVisionConfirmed: true, history: null, vision: v, ...o,
});
const page = (body: string, head = '') => `<html><head>${head}</head><body>${'<p>filler text for a real page </p>'.repeat(40)}${body}</body></html>`;
const cls = (d: ReturnType<typeof decide>) => [d.classification, d.rule_id];

describe('registry', () => {
  it('covers every detail-page attribute except imageUrl', () => {
    const want = ['extract.price', 'extract.outOfStock', 'feedback.avgRating', 'feedback.commentCount', 'extract.pricePerUnit', 'extract.netQuantity', 'extract.description',
      'extract.instructions', 'extract.ingredients', 'extract.bulletPoints', 'extract.promotionText', 'extract.brand', 'extract.manufacturer', 'extract.name', 'extract.seller',
      'extract.sellerType', 'extract.sponsored', 'extract.hasRichContent', 'extract.video', 'extract.gtin', 'extract.productNo', 'extract.groupId'];
    expect(ATTRIBUTE_SPECS.map((s) => s.attribute).sort()).toEqual(want.sort());
    expect(attributeSpec('extract.imageUrl')).toBeNull();
  });
  it('maps Hub spellings to the registry (extract.priceperunit)', () => expect(normAttr('`extract.priceperunit`')).toBe('extract.pricePerUnit'));
  it('loads team rules per attribute, most used first, case-insensitively', () => {
    const g = guidanceFor('extract.promotionText');
    expect(g.length).toBeGreaterThan(3);
    expect(g[0]!.popularity).toBeGreaterThanOrEqual(g[1]!.popularity);
    expect(guidanceFor('extract.pricePerUnit').some((r) => /unselected variant/.test(r.text))).toBe(true);
  });
  it('puts the team rules and the page tiles into the prompt', () => {
    const img = { data: Buffer.from('x'), mediaType: 'image/jpeg' };
    const parts = promptParts({ retailer: 'R', attribute: 'extract.description', guidance: ['rule one'], shots: [{ role: 'anomaly_date', url: 'u', images: [img, img, img], coverage: 'partial' }] });
    const text = parts.filter((p) => p.kind === 'text').map((p) => (p as any).text).join('\n');
    expect(text).toContain('- rule one');
    expect(text).toContain('3 consecutive tiles');
    expect(text).toContain('continues below');
    expect(parts.filter((p) => p.kind === 'image')).toHaveLength(3);
  });
});

describe('normalisers on real crawler values', () => {
  const q = (s: string) => normalizeValue('quantity', s);
  it.each([['24 x 200ml', '4.8 l'], ['24 x 200ml', '200 ml'], ['460mL x 460ml', '460 ml'], ['12 oz - 24 x 12 oz', '12 oz'], ['12 fl oz', '355 ml'], ['500g / 2', '500 g'], ['2/250 g', '2 x 250 g']])(
    'netQuantity "%s" ≡ "%s" (x and / separators are equal)', (a, b) => expect(compareValues('quantity', q(a), q(b))).toBe('MATCH'));
  it('netQuantity: different sizes mismatch; a bare number has no unit', () => {
    expect(compareValues('quantity', q('500 ml'), q('1 l'))).toBe('MISMATCH');
    expect(q('6').state).toBe('UNPARSEABLE');
  });
  const u = (s: string) => normalizeValue('unit_price', s, { currency: 'EUR', decimal: ',' });
  it('pricePerUnit: "1 kg = 9,98 €" ≡ "(9,98 €/kg)" ≡ "0,998 €/100 g"', () => {
    expect(compareValues('unit_price', u('1 kg = 9,98 €'), u('(9,98 €/kg)'))).toBe('MATCH');
    expect(compareValues('unit_price', u('(9,98 €/kg)'), u('0,998 € / 100 g'))).toBe('MATCH');
    expect(compareValues('unit_price', normalizeValue('unit_price', '$3.08 per 100ml', { currency: 'USD' }), normalizeValue('unit_price', '$30.80/l', { currency: 'USD' }))).toBe('MATCH');
  });
  it('pricePerUnit: a bare price is the main price, not a unit price', () => expect(u('5,99 €').state).toBe('UNPARSEABLE'));
  it('gtin: space-separated lists compare as sets, 12 and 13 digit forms are equal', () =>
    expect(compareValues('identifier', normalizeValue('identifier', '610355947969 886860617905'), normalizeValue('identifier', '0610355947969'))).toBe('MATCH'));
  it('brand: "Visit the Samsung Store" ≡ "Samsung"; "," is junk', () => {
    expect(compareValues('short_text', normalizeValue('short_text', 'Samsung'), normalizeValue('short_text', 'Visit the Samsung Store'))).toBe('MATCH');
    expect(normalizeValue('short_text', ',').state).toBe('ABSENT');
  });
  it('sellerType: retailer name → 1P, anyone else → 3P', () => {
    expect(sellerTypeOf('Verkoop door bol', 'Bol-NL')).toBe('1P');
    expect(sellerTypeOf('PakHuis.eu', 'Bol-NL')).toBe('3P');
    expect(sellerTypeOf('Ships from and sold by Amazon.es', 'Amazon-ES')).toBe('1P');
  });
  it('bulletPoints JSON arrays and repeated DOM content still match the visible excerpt', () => {
    const ex = normalizeValue('long_text', '["Pop-Tarts® Super Stuffed Cinnamon Caramel toaster pastries with 50% more filling", "Great for breakfast", "Great for breakfast"]');
    expect(compareValues('long_text', ex, normalizeValue('long_text', 'Pop-Tarts Super Stuffed Cinnamon Caramel toaster pastries with 50% more filling'))).toBe('MATCH');
  });
  it('flags: "false" is a value, null is missing, a localized "Gesponsert" label is true', () => {
    expect(normalizeValue('flag', 'false').value).toBe(false);
    expect(normalizeValue('flag', null).state).toBe('ABSENT');
    expect(normalizeValue('flag', 'Gesponsert').value).toBe(true);
  });
});

describe('absence guard: "not on the screenshot" never decides DOM-only attributes', () => {
  it('gtin extracted, not visible, no DOM check → manual (never TRUE)', () => expect(cls(decide(base('extract.gtin', '0610355947969', absent())))).toEqual(['NEEDS_MANUAL_REVIEW', 'D0_dom_not_checked']));
  it('description extracted, not visible, no DOM check → manual', () => expect(decide(base('extract.description', 'A long description', absent('no description section'))).classification).toBe('NEEDS_MANUAL_REVIEW'));
  it('description null, not visible → manual (not FALSE)', () => expect(decide(base('extract.description', null, absent('section not shown'))).classification).toBe('NEEDS_MANUAL_REVIEW'));
  it('ingredients only inside an image + extracted null → FALSE (team rule: image text is not extractable)', () =>
    expect(cls(decide(base('extract.ingredients', null, absent('only in an image: photo of the label'))))).toEqual(['FALSE_ANOMALY', 'S7_absent_confirmed']));
  it('ingredients only inside an image + extracted text → TRUE', () =>
    expect(decide(base('extract.ingredients', 'Water, sugar', absent('only in an image: photo of the label'))).classification).toBe('TRUE_ANOMALY'));
  it('hasRichContent "NO" on a partially covered page → manual; on a fully covered page → decides', () => {
    expect(decide(base('extract.hasRichContent', 'true', shows('NO'), { screenshotCoverage: 'partial' })).classification).toBe('NEEDS_MANUAL_REVIEW');
    expect(cls(decide(base('extract.hasRichContent', 'true', shows('NO'), { screenshotCoverage: 'full' })))).toEqual(['TRUE_ANOMALY', 'S9_value_mismatch']);
    expect(cls(decide(base('extract.hasRichContent', 'false', shows('NO'), { screenshotCoverage: 'full' })))).toEqual(['FALSE_ANOMALY', 'S6_match']);
  });
});

describe('DOM path (archived HTML of the same crawl), capped at approval', () => {
  const ld = '<script type="application/ld+json">{"@type":"Product","name":"X","gtin13":"0610355947969"}</script>';
  it('gtin in JSON-LD but not on the screenshot → FALSE, score ≤ 79, never auto (team rule)', () => {
    const dom = domEvidence(page('', ld), 200, 'identifier', '610355947969');
    const d = decide(base('extract.gtin', '610355947969', absent(), { dom }));
    expect(cls(d)).toEqual(['FALSE_ANOMALY', 'D1_value_in_dom']);
    expect(d.confidence_score).toBeLessThanOrEqual(79);
    expect(d.eligibility).toBe('APPROVAL');
    expect(d.evidence_path).toBe('ARCHIVE');
  });
  it('gtin null but JSON-LD has one → TRUE', () => expect(cls(decide(base('extract.gtin', null, absent(), { dom: domEvidence(page('', ld), 200, 'identifier', null) })))).toEqual(['TRUE_ANOMALY', 'D3_dom_has_value']));
  it('gtin extracted that is nowhere on the page while JSON-LD lists another → TRUE', () =>
    expect(cls(decide(base('extract.gtin', '4006381333931', absent(), { dom: domEvidence(page('', ld), 200, 'identifier', '4006381333931') })))).toEqual(['TRUE_ANOMALY', 'D2_dom_value_differs']));
  it('gtin null and no identifier anywhere on the page → FALSE (approval)', () =>
    expect(cls(decide(base('extract.gtin', null, absent(), { dom: domEvidence(page(''), 200, 'identifier', null) })))).toEqual(['FALSE_ANOMALY', 'D5_absent_in_dom']));
  it('description in a collapsed accordion (in the DOM, not on the screenshot) → FALSE (team rule)', () => {
    const text = 'The Meta Quest 3S Elite Strap with Battery gives you up to two hours of extra play time with balanced comfort';
    const dom = domEvidence(page(`<div class="accordion collapsed" hidden><p>${text}</p></div>`), 200, 'long_text', text);
    expect(cls(decide(base('extract.description', text, absent(), { dom })))).toEqual(['FALSE_ANOMALY', 'D1_value_in_dom']);
  });
  it('blocked archive → manual', () => expect(cls(decide(base('extract.gtin', '610355947969', absent(), { dom: domEvidence('<html>captcha: are you a robot</html>', 200, 'identifier', '610355947969') })))).toEqual(['NEEDS_MANUAL_REVIEW', 'D0_dom_unavailable']));
  it('identity unconfirmed blocks the DOM path too', () => expect(decide(base('extract.gtin', '610355947969', absent(), { productIdentity: 'UNCERTAIN', identityVisionConfirmed: false, vision: vision({ value_state: 'ABSENT', product_identity: 'UNCERTAIN' }), dom: domEvidence(page('', ld), 200, 'identifier', '610355947969') })).classification).toBe('NEEDS_MANUAL_REVIEW'));
});

describe('screenshot comparison for the new attributes', () => {
  it('netQuantity "24 x 200ml" vs screenshot "24 x 200 ml" → FALSE', () => expect(cls(decide(base('extract.netQuantity', '24 x 200ml', shows('24 x 200 ml'))))).toEqual(['FALSE_ANOMALY', 'S6_match']));
  it('netQuantity bare "6" vs screenshot "500 ml" → TRUE (team rule: a number without unit must stay null)', () => expect(decide(base('extract.netQuantity', '6', shows('500 ml'))).classification).toBe('TRUE_ANOMALY'));
  it('faithful copy of an odd value ("460mL x 460ml" on both sides) → FALSE', () => expect(cls(decide(base('extract.netQuantity', '460mL x 460ml', shows('460mL x 460ml'))))).toEqual(['FALSE_ANOMALY', 'S6_match']));
  it('pricePerUnit null but shown → TRUE; a main price extracted as unit price → TRUE', () => {
    expect(cls(decide(base('extract.pricePerUnit', null, shows('(9,98 €/kg)'))))).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
    expect(decide(base('extract.pricePerUnit', '5,99 €', shows('(9,98 €/kg)'))).classification).toBe('TRUE_ANOMALY');
  });
  it('description: visible excerpt contained in the extracted text → FALSE; unrelated text → TRUE; partial → manual', () => {
    const full = 'UNLEASH THE ULTRA BEAST: Ultra Sunrise energy drink will get you started but is great anytime. Fortified with vitamins and zero sugar.';
    expect(cls(decide(base('extract.description', full, shows('UNLEASH THE ULTRA BEAST: Ultra Sunrise energy drink will get you started'))))).toEqual(['FALSE_ANOMALY', 'S6_match']);
    expect(decide(base('extract.description', full, shows('Stainless steel thermos keeps drinks cold for twenty four hours and hot for twelve'))).classification).toBe('TRUE_ANOMALY');
    expect(decide(base('extract.description', full, shows('Ultra Sunrise drink with orange taste, caffeine and taurine for long mornings'))).classification).toBe('NEEDS_MANUAL_REVIEW');
  });
  it('promotionText: shipping text extracted while no product promotion is shown → TRUE (team rule)', () =>
    expect(cls(decide(base('extract.promotionText', 'Free shipping on orders over $35', absent('no product promotion shown'))))).toEqual(['TRUE_ANOMALY', 'S10_extracted_not_displayed']));
  it('brand matches through "Visit the … Store"', () => expect(decide(base('extract.brand', 'Dove', shows('Visit the Dove Store'))).classification).toBe('FALSE_ANOMALY'));
  it('sellerType 3P vs "Sold by PakHuis.eu" on Bol → FALSE; 1P vs a marketplace seller → TRUE', () => {
    expect(decide(base('extract.sellerType', '3P', shows('Verkoop door PakHuis.eu'), { retailer: 'Bol-NL' })).classification).toBe('FALSE_ANOMALY');
    expect(decide(base('extract.sellerType', '1P', shows('Verkoop door PakHuis.eu'), { retailer: 'Bol-NL' })).classification).toBe('TRUE_ANOMALY');
  });
  it('sponsored: localized label extracted, label shown → FALSE', () => expect(decide(base('extract.sponsored', 'Gesponsert', shows('YES'))).classification).toBe('FALSE_ANOMALY'));
  it('groupId (team rule: only for products with variants)', () => {
    expect(cls(decide(base('extract.groupId', null, shows('NO_VARIANTS'))))).toEqual(['FALSE_ANOMALY', 'V1_single_product_no_group']);
    expect(cls(decide(base('extract.groupId', 'B005KRSWM6', shows('NO_VARIANTS'))))).toEqual(['TRUE_ANOMALY', 'V2_group_on_single_product']);
    expect(cls(decide(base('extract.groupId', null, shows('HAS_VARIANTS'))))).toEqual(['TRUE_ANOMALY', 'V3_variants_without_group']);
    const dom = domEvidence(page('<script>var data={"parentAsin":"B005KRSWM6"}</script><span>x</span>'), 200, 'variants', 'B005KRSWM6');
    expect(cls(decide(base('extract.groupId', 'B005KRSWM6', shows('HAS_VARIANTS'), { dom })))).toEqual(['FALSE_ANOMALY', 'D1_value_in_dom']);
  });
});

describe('team rule: a price of 0.00 must not be extracted', () => {
  const zero = (extracted: unknown) => decide(base('extract.price', extracted, shows('0,00€'), { retailer: 'Carrefour-FR', extractedSource: 'dbx_same_crawl' }));
  it('page shows 0,00€, crawler stored null → FALSE', () => expect(cls(zero(null))).toEqual(['FALSE_ANOMALY', 'S7_zero_price_not_extracted']));
  it('page shows 0,00€, crawler stored 0,00 € → TRUE', () => expect(cls(zero('0,00 €'))).toEqual(['TRUE_ANOMALY', 'S9_zero_price_extracted']));
});

describe('fixes from the first real run (Amazon CSV)', () => {
  it('netQuantity "5 count x 4" / "Pack of 4" is an item count → TRUE (team rule), even when the DOM has the text', () => {
    const ex = ['5 count x 4', 'Pack of 4'];
    const dom = domEvidence(page('<span>5 count x 4</span><span>Pack of 4</span>'), 200, 'quantity', ex);
    expect(cls(decide(base('extract.netQuantity', ex, absent('only count and pack information'), { dom })))).toEqual(['TRUE_ANOMALY', 'Q1_not_a_net_quantity']);
    expect(decide(base('extract.netQuantity', ['225 grams x 2', 'Pack of 2'], shows('225 grams (Pack of 2)'))).classification).toBe('FALSE_ANOMALY');
  });
  it('"only in an image" while the extracted description is fully in the DOM → manual (sources disagree)', () => {
    const text = 'Descripción del producto Echa un vistazo a nuestra otra variedad de golosinas buscas dulces para compartir';
    const dom = domEvidence(page(`<div>${text}</div>`), 200, 'long_text', text);
    expect(cls(decide(base('extract.description', text, absent('only in an image: brand logo banner'), { dom })))).toEqual(['NEEDS_MANUAL_REVIEW', 'D6_image_vs_dom_conflict']);
  });
});

describe('pricePerUnit: screenshot misreads are not trusted (#540, Amazon-UK Malibu)', () => {
  const html = page('<div id="corePrice"><span>£20.25</span> <span>(£20,250.00 / l)</span></div>');
  const dom = domEvidence(html, 200, 'unit_price', '£20250.00/l', { currency: 'GBP', decimal: '.' });
  const uk = { retailer: 'Amazon-UK', currency: 'GBP', decimal: '.' as const };

  it('finds the extracted unit price in the archived page, with thousands separators and spaces', () => {
    expect(dom.extracted_found).toEqual(['20250.00 GBP / l'].map((x) => normalizeValue('unit_price', '£20250.00/l', { currency: 'GBP', decimal: '.' }).display));
    expect(dom.unit_prices!.length).toBeGreaterThan(0);
  });

  it('main price read as the unit price → DOM decides: FALSE (value in page), not TRUE', () => {
    const v = vision({ visible_attribute_value: '£20.25/l', other_values_that_could_be_confused: ['£20.25', '£25.65'] });
    const d = decide(base('extract.pricePerUnit', '£20250.00/l', v, { ...uk, heroPrice: '£20.25', dom }));
    expect(cls(d)).toEqual(['FALSE_ANOMALY', 'D1_value_in_dom']);
    expect(d.eligibility).not.toBe('AUTO');
  });

  it('×1000 difference without the hero price still triggers the guard', () => {
    const d = decide(base('extract.pricePerUnit', '£20250.00/l', shows('£20.25/l'), { ...uk, dom }));
    expect(d.rule_id).toBe('D1_value_in_dom');
  });

  it('without page evidence the misread goes to manual review', () => {
    const d = decide(base('extract.pricePerUnit', '£20250.00/l', shows('£20.25/l'), { ...uk }));
    expect(d.classification).toBe('NEEDS_MANUAL_REVIEW');
  });

  it('a genuine mismatch (not main price, not ×1000) is still TRUE', () => {
    const d = decide(base('extract.pricePerUnit', '£12.00/l', shows('£28.93/l'), { ...uk, heroPrice: '£20.25', dom }));
    expect(cls(d)).toEqual(['TRUE_ANOMALY', 'S9_value_mismatch']);
  });

  it('the page shows a different unit price than extracted → D2 TRUE', () => {
    const d2 = domEvidence(page('<span>£20.25</span> <span>(£28.93 / l)</span>'), 200, 'unit_price', '£20250.00/l', { currency: 'GBP', decimal: '.' });
    const d = decide(base('extract.pricePerUnit', '£20250.00/l', shows('£20.25/l'), { ...uk, heroPrice: '£20.25', dom: d2 }));
    expect(cls(d)).toEqual(['TRUE_ANOMALY', 'D2_dom_value_differs']);
  });
});

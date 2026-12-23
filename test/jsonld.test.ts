// JSON-LD evidence: parsing, attribute mapping, product matching, and the combined decision (scenarios A–F of the brief).
// Structures are taken from real archived pages (Instacart, Kroger family, Plus-NL, Coles-AU, ASDA, Publix, Kodiak at Costco).
import { describe, expect, it } from 'vitest';
import { decide, type DecisionInput } from '../src/core/rules/decide.js';
import { jsonLdEvidence, jsonLdSources, parseBlock, preferredQuantity, quantityInName, type JsonLdInput } from '../src/core/evidence/jsonld.js';
import { assessReason, parseAiReason } from '../src/core/evidence/aiReason.js';
import { domExplanation, domStatus, recommendedValue, screenshotStatus } from '../src/core/evidence/validation.js';
import { reportCsv } from '../src/server/report.js';
import type { ClaimCheck, VisionResult, VisionShotFinding } from '../src/integrations/vision.js';

const ld = (...o: (object | string)[]) => `<html><body>${o.map((x) => `<script type="application/ld+json">${typeof x === 'string' ? x : JSON.stringify(x)}</script>`).join('')}<p>${'Product page text. '.repeat(40)}</p></body></html>`;
// The Instacart page the team sent with the brief.
const CREAMER = { '@type': 'Product', name: 'International Delight Coffee Creamer, Hazelnut', image: ['https://x/i.jpg'], category: 'Dairy and Lactose Free Creamers', brand: { '@type': 'Brand', name: 'International Delight' }, size: '1.42 L',
  offers: { '@type': 'Offer', price: '6.46', priceCurrency: 'USD', url: 'https://www.instacart.ca/store/products/24332139-international-delight-classic-hazelnut-coffee-creamer-1-42-l', availability: 'https://schema.org/InStock' } };
const PAGE = ld({ '@context': 'https://schema.org', '@graph': [CREAMER] });
const ev = (attribute: string, html: string | null, o: Partial<JsonLdInput> = {}) => jsonLdEvidence({ html, attribute, extracted: null, productNo: '24332139', names: ['International Delight Coffee Creamer, Hazelnut'], ...o });

const shot = (o: Partial<VisionShotFinding> = {}): VisionShotFinding => ({ role: 'anomaly_date', available: true, product_identity: 'MATCH', visible_product_name: 'X', visible_product_number: null,
  page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false, attribute_visibility: 'NOT_VISIBLE', visible_attribute_value: null, attribute_location: null, attribute_bbox: null,
  value_state: 'ABSENT', absence_evidence: null, availability_shown: 'IN_STOCK', out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: [], observations: '', ...o });
const shown = (v: string, o: Partial<VisionShotFinding> = {}) => shot({ value_state: 'DISPLAYED', attribute_visibility: 'VISIBLE', visible_attribute_value: v, ...o });
const vis = (s: VisionShotFinding): VisionResult => ({ shots: [s], layout_changed: null, legitimate_value_change: null, same_product_across_shots: 'UNCERTAIN', screenshot_comparison_summary: '', model_confidence: 'HIGH', verdict: 'CONCLUSIVE' });
const check = (o: Partial<ClaimCheck> = {}): ClaimCheck => ({ claimed_text_visible: 'NOT_ASKED', visible_text: null, text_role: 'NOT_FOUND', rule_applied: null, value_elsewhere: null, collapsed_section: null, page_complete: true, explanation: 'Nothing found.', ...o });
const ABSENT = { reasoning: 'No value is found on the page. | Direct evidence (no)', presence: 'absent', attribute_value: null as any };
const input = (attribute: string, extracted: unknown, s: VisionShotFinding, o: Partial<DecisionInput> = {}): DecisionInput => ({
  retailer: 'Any-XX', attribute, extractedAtDetection: extracted, extractedSource: 'docs_same_crawl', productIdentity: 'MATCH', history: null, vision: vis(s), screenshotCoverage: 'full',
  screenshot: { url: 'https://x/a.jpg', ts: '2026-12-19T06:00:00Z', dateMatches: true },
  ...(extracted === null ? { nullCase: { reason: parseAiReason(ABSENT), check: check(), claimedInSource: null, structuredValue: null } } : {}), ...o });
const both = (attribute: string, extracted: unknown, s: VisionShotFinding, html: string | null, o: Partial<DecisionInput> = {}, h: Partial<JsonLdInput> = {}) => {
  const i = input(attribute, extracted, s, o), jsonld = ev(attribute, html, { extracted, seen: s.visible_attribute_value, ...h });
  return { before: decide(i), after: decide({ ...i, jsonld }), jsonld };
};
const v = (d: ReturnType<typeof decide>) => [d.classification, d.rule_id];

describe('JSON-LD parsing', () => {
  it('reads @graph, arrays, single objects and several scripts, and reports the property path', () => {
    expect(ev('extract.netQuantity', PAGE)).toMatchObject({ value: '1.42 L', path: 'script[0].@graph[0].size', usable: true, status: 'DOM_MISMATCH' });
    expect(ev('extract.brand', ld([CREAMER]))).toMatchObject({ value: 'International Delight', path: 'script[0][0].brand' });
    const r = ev('extract.price', ld({ '@type': 'BreadcrumbList', itemListElement: [] }, { '@type': 'WebSite', name: 'Shop' }, CREAMER));
    expect(r).toMatchObject({ value: '6.46', path: 'script[2].offers.price', scripts: 3, products: 1 });
  });
  it('skips malformed scripts and still uses the good ones', () => {
    const r = ev('extract.brand', ld('{"@type":"Product","name":', CREAMER));
    expect(r).toMatchObject({ value: 'International Delight', malformed: 1, scripts: 2, usable: true });
    expect(ev('extract.brand', ld('not json'))).toMatchObject({ status: 'DOM_UNAVAILABLE', malformed: 1, value: null });
  });
  it('repairs common breakage: CDATA, comments, trailing commas, raw line breaks', () => {
    expect(parseBlock('//<![CDATA[\n{"a":1,}\n//]]>')).toEqual({ a: 1 });
    expect(parseBlock('<!-- {"a":"x\ny"} -->')).toEqual({ a: 'x y' });
    expect(parseBlock('{"a":')).toBeUndefined();
    expect(parseBlock('  ')).toBeUndefined();
  });
  it('follows @id references and ignores key case (Plus-NL "Gtin13")', () => {
    const g = ld({ '@graph': [{ '@type': 'Product', name: CREAMER.name, sku: '24332139', brand: { '@id': '#b' }, Gtin13: '3124480197368' }, { '@type': 'Brand', '@id': '#b', name: 'Delight' }] });
    expect(ev('extract.brand', g).value).toBe('Delight');
    expect(ev('extract.gtin', g).value).toBe('3124480197368');
  });
  it('says when there is nothing to check', () => {
    expect(ev('extract.brand', null).status).toBe('DOM_UNAVAILABLE');
    expect(ev('extract.brand', '<html><body>no data</body></html>').status).toBe('DOM_UNAVAILABLE');
    expect(ev('extract.promotionText', PAGE).status).toBe('DOM_NOT_APPLICABLE');
    expect(ev('extract.ingredients', PAGE).status).toBe('DOM_ATTRIBUTE_NOT_FOUND');
  });
});

describe('attribute mapping', () => {
  const p = (o: object) => ld({ '@type': 'Product', name: 'Acme Thing', sku: '24332139', ...o });
  const names = { names: ['Acme Thing'] };
  it('covers the attributes in the brief', () => {
    for (const a of ['extract.name', 'extract.brand', 'extract.price', 'extract.currency', 'extract.outOfStock', 'extract.imageUrl', 'extract.category', 'extract.netQuantity', 'extract.sku', 'extract.gtin']) expect(jsonLdSources(a), a).toBeTruthy();
  });
  it('does not take "size" for a net quantity unless it is one', () => {
    for (const size of ['18 ct', '30 each', 'XL', '42']) expect(ev('extract.netQuantity', p({ size }), names), size).toMatchObject({ status: 'DOM_ATTRIBUTE_NOT_FOUND', value: null });
    expect(ev('extract.netQuantity', p({ size: { '@type': 'QuantitativeValue', value: 500, unitCode: 'MLT' } }), names).value).toBe('500 ml');
    expect(ev('extract.netQuantity', p({ additionalProperty: [{ '@type': 'PropertyValue', name: 'Nettoinhalt', value: '750 ml' }, { name: 'Farbe', value: '3 l' }] }), names)).toMatchObject({ value: '750 ml', path: 'script[0].additionalProperty[0]' });
  });
  it('does not trust a weight alone: it can be the shipping weight', () => {
    expect(ev('extract.netQuantity', p({ weight: { value: '2.4 kg' } }), names)).toMatchObject({ status: 'DOM_UNVERIFIED', usable: false });
    expect(ev('extract.netQuantity', p({ weight: { value: 'ca. 235 g' } }), { ...names, seen: 'ca. 235 g' })).toMatchObject({ usable: true });
  });
  it('reads the quantity a product name ends with (Kroger), not a nutrient amount', () => {
    expect(quantityInName('Zevia® Cherry Cola Zero Calorie Soda Cans, 6 pk / 12 fl oz')).toBe('6 pk / 12 fl oz');
    expect(quantityInName('Premier Protein Shake, Cookie Dough, 30g Protein, 11 Fl Oz, 4 Ct, 4 pk / 11 fl oz')).toBe('4 pk / 11 fl oz');
    expect(quantityInName('Kroger® Decaf Tea, 1 ct')).toBeNull();
    expect(quantityInName('Shake 30g Protein 330 ml')).toBeNull();
  });
  it('flags JSON-LD that contradicts itself, and lets the screenshot say which value is meant (Kodiak: 24 oz / 4.5 lbs)', () => {
    const k = ld({ '@type': 'Product', name: 'Kodiak Cakes Flapjack and Waffle Mix, 4.5 lbs', sku: '24332139', size: '24 oz' }), n = { names: ['Kodiak Cakes Flapjack and Waffle Mix, 4.5 lbs'] };
    expect(ev('extract.netQuantity', k, n)).toMatchObject({ status: 'DOM_UNVERIFIED', usable: false });
    expect(ev('extract.netQuantity', k, { ...n, seen: '4.5 lbs' })).toMatchObject({ value: '4.5 lbs', usable: true });
  });
  it('rejects shop boilerplate and repeated names as a description', () => {
    for (const description of ['Buy ASDA Strawberry Flavoured Milk 1 Litre online at ASDA Groceries. The same great price as in store, delivered to your door.', 'Bestel Acme Thing 330 Milliliter online op plus.nl. Laat je boodschappen thuis bezorgen.', 'Acme Thing 10.8 oz'])
      expect(ev('extract.description', p({ description }), names).status, description).toBe('DOM_ATTRIBUTE_NOT_FOUND');
    expect(ev('extract.description', p({ description: 'A smooth hazelnut creamer that turns every morning coffee into a rich, sweet treat without lactose.' }), names).usable).toBe(true);
  });
  it('ignores a price of 0, list prices, and zero reviews; a price range is not one price', () => {
    expect(ev('extract.price', p({ offers: { price: 0 } }), names).value).toBeNull();
    expect(ev('extract.price', p({ offers: { priceSpecification: [{ price: 9, priceType: 'https://schema.org/ListPrice' }, { price: 7 }] } }), names)).toMatchObject({ value: '7', usable: true });
    expect(ev('extract.price', p({ offers: { '@type': 'AggregateOffer', lowPrice: 5, highPrice: 9 } }), names).usable).toBe(false);
    expect(ev('feedback.commentCount', p({ aggregateRating: { reviewCount: 0 } }), names).value).toBeNull();
    // Plus-NL puts the pack size in referenceQuantity: that is not a unit price.
    expect(ev('extract.pricePerUnit', p({ offers: { priceSpecification: { '@type': 'UnitPriceSpecification', price: 1.09, priceCurrency: 'EUR', referenceQuantity: { value: '330', unitCode: 'MLT' } } } }), names).value).toBeNull();
  });
});

describe('product and variant matching', () => {
  it('does not use another product\'s data', () => {
    const other = ld({ '@type': 'Product', name: 'Oreo Family Size Cookies', brand: 'Oreo', sku: '999' });
    expect(ev('extract.brand', other)).toMatchObject({ status: 'DOM_UNVERIFIED', usable: false, identity: { result: 'MISMATCH' } });
    const related = ld({ '@type': 'WebPage', isRelatedTo: [{ '@type': 'Product', name: 'International Delight Vanilla', brand: 'Other' }] });
    expect(ev('extract.brand', related).value).toBeNull();
  });
  it('matches the product id at the end of the URL (Grofers)', () => {
    const g = ld({ '@type': 'Product', name: 'Raw Pressery Coconut Water', sku: '670643', url: 'https://blinkit.com/prn/raw-pressery-coconut-water/prid/670643', offers: { price: 322, availability: 'https://schema.org/OutOfStock' } });
    const o = { productNo: '605693-2x750ml', names: ['Raw Pressery Coconut Water - 2 x 750 ml'] };
    expect(ev('extract.price', g, { ...o, url: 'https://blinkit.com/prn//prid/670643' }).identity).toMatchObject({ result: 'MATCH', strong: true });
    expect(ev('extract.price', g, { ...o, url: 'https://blinkit.com/prn//prid/999999' }).identity.strong).toBe(false);
  });
  it('rejects another pack size of the same product', () => {
    expect(ev('extract.netQuantity', ld({ '@type': 'Product', name: 'Fanta Grape Soda 2 L', size: '2 L' }), { productNo: '1', names: ['Fanta Grape Soda 1.25 L'] })).toMatchObject({ usable: false, identity: { result: 'MISMATCH' } });
  });
  it('picks our variant from a ProductGroup and refuses to guess when it is not named', () => {
    const g = { '@type': 'ProductGroup', name: 'Acme Shampoo', brand: 'Acme', url: 'https://x.com/p/acme-shampoo', hasVariant: [{ '@type': 'Product', sku: 'AA111', name: 'Acme Shampoo', size: '250 ml' }, { '@type': 'Product', sku: 'BB222', name: 'Acme Shampoo', size: '500 ml' }] };
    const o = { names: ['Acme Shampoo'], url: 'https://x.com/p/acme-shampoo' };
    expect(ev('extract.netQuantity', ld(g), { ...o, productNo: 'BB222' })).toMatchObject({ value: '500 ml', usable: true });
    expect(ev('extract.brand', ld(g), { ...o, productNo: 'BB222' })).toMatchObject({ value: 'Acme', usable: true });
    expect(ev('extract.netQuantity', ld(g), { ...o, productNo: 'ZZ999' }).usable).toBe(false);
  });
});

describe('decision with three sources', () => {
  it('A: null, in JSON-LD, not on the screenshot → TRUE, and never claims it was visible', () => {
    const { before, after } = both('extract.netQuantity', null, shot(), PAGE);
    expect(v(before)).toEqual(['FALSE_ANOMALY', 'NL10_absent_on_page']);
    expect(v(after)).toEqual(['TRUE_ANOMALY', 'J1_dom_only']);
    expect(after.reason).toContain('Attribute is available in the DOM through JSON-LD structured data but is not visible in the screenshot. The attribute was not extracted, resulting in a True Anomaly.');
    expect(after).toMatchObject({ eligibility: 'APPROVAL', evidence_path: 'ARCHIVE', comparison: { result: 'MISSING_IN_EXTRACTION', screenshot_value: null } });
    expect(after.confidence_score).toBeLessThanOrEqual(79);
  });
  it('A: says so when the brand only appears inside the product title (the creamer from the brief)', () => {
    const { after } = both('extract.brand', null, shot({ visible_product_name: 'International Delight Coffee Creamer, Hazelnut' }), PAGE);
    expect(v(after)).toEqual(['TRUE_ANOMALY', 'J1_dom_only']);
    expect(after.reason).toMatch(/only appears inside the product title "International Delight Coffee Creamer/);
  });
  it('B: null, in JSON-LD and on the screenshot → TRUE', () => {
    const x = both('extract.brand', null, shown('International Delight'), PAGE, { nullCase: { reason: parseAiReason(ABSENT), check: check({ text_role: 'ATTRIBUTE_VALUE', visible_text: 'International Delight', claimed_text_visible: 'YES' }), claimedInSource: null, structuredValue: null } });
    expect(x.after.classification).toBe('TRUE_ANOMALY');
    const o = { decision: x.after, jsonld: x.jsonld, screenshots: { vision: vis(shown('International Delight')) } };
    expect(domExplanation(o)).toContain('Attribute is available in both the DOM and screenshot, but the extraction returned null.');
    // The two readings of the screenshot disagreed; the JSON-LD settles it.
    const y = both('extract.brand', null, shown('International Delight'), PAGE);
    expect(y.before.classification).toBe('NEEDS_MANUAL_REVIEW');
    expect(v(y.after)).toEqual(['TRUE_ANOMALY', 'J2_dom_and_screenshot']);
  });
  it('C: wrong value extracted, JSON-LD has the right one, not on the screenshot → TRUE', () => {
    const { before, after } = both('extract.netQuantity', '1.25 L', shot(), PAGE);
    expect(before.classification).toBe('NEEDS_MANUAL_REVIEW');
    expect(v(after)).toEqual(['TRUE_ANOMALY', 'J3_dom_value_differs']);
    expect(after.reason).toContain('The extracted value does not match the corresponding structured product information available in the DOM. The attribute is not visible in the screenshot.');
    // Same amount in another unit is not a difference.
    expect(v(both('extract.netQuantity', '1420 ml', shot(), PAGE).after)).toEqual(['FALSE_ANOMALY', 'J5_dom_match']);
  });
  it('D: null everywhere → FALSE stays, with the JSON-LD absence as support', () => {
    const { before, after, jsonld } = both('extract.ingredients', null, shot(), PAGE);
    expect(after).toEqual(before);
    expect(v(after)).toEqual(['FALSE_ANOMALY', 'NL10_absent_on_page']);
    expect(domExplanation({ decision: after, jsonld, screenshots: { vision: vis(shot()) } })).toMatch(/JSON-LD has no ingredients either/);
  });
  it('E: on the screenshot, not in JSON-LD → TRUE stays', () => {
    const bare = ld({ '@type': 'Product', name: CREAMER.name, sku: '24332139' });
    const x = both('extract.netQuantity', null, shown('1.42 L'), bare, { nullCase: { reason: parseAiReason({ reasoning: 'Found "1.42 L".', presence: 'present', attribute_value: '1.42 L' }), check: null, claimedInSource: null, structuredValue: null } });
    expect(v(x.after)).toEqual(['TRUE_ANOMALY', 'S8_displayed_not_extracted']);
    expect(x.jsonld.status).toBe('DOM_ATTRIBUTE_NOT_FOUND');
  });
  it('net quantity on the page and in the JSON-LD differ → the JSON-LD is preferred (Fanta: 12 fl oz / 2 L)', () => {
    const accepted = { nullCase: { reason: parseAiReason(ABSENT), check: check({ text_role: 'ATTRIBUTE_VALUE', visible_text: '12 fl oz', claimed_text_visible: 'YES' }), claimedInSource: null, structuredValue: null } } as Partial<DecisionInput>;
    const x = both('extract.netQuantity', null, shown('12 fl oz'), PAGE, accepted);
    expect(v(x.after)).toEqual(['TRUE_ANOMALY', 'J6_dom_preferred']);
    expect(recommendedValue({ decision: x.after, jsonld: x.jsonld })).toEqual({ value: '1.42 L', source: 'JSON-LD' });
    expect(v(both('extract.netQuantity', '1.42 L', shown('12 fl oz'), PAGE).after)).toEqual(['FALSE_ANOMALY', 'J6_dom_preferred']);
  });
  it('F: other attributes that disagree → manual', () => {
    const accepted = { nullCase: { reason: parseAiReason(ABSENT), check: check({ text_role: 'ATTRIBUTE_VALUE', visible_text: 'fairlife', claimed_text_visible: 'YES' }), claimedInSource: null, structuredValue: null } } as Partial<DecisionInput>;
    expect(v(both('extract.brand', null, shown('fairlife'), PAGE, accepted).after)).toEqual(['NEEDS_MANUAL_REVIEW', 'J4_dom_screenshot_conflict']);
    expect(v(both('extract.price', '6.46', shown('$5.99'), PAGE, { currency: 'USD' }).after)).toEqual(['NEEDS_MANUAL_REVIEW', 'J4_dom_screenshot_conflict']);
  });
  it('F: a product that can\'t be matched never decides', () => {
    const other = ld({ '@type': 'Product', name: 'Oreo Family Size Cookies', brand: 'Oreo', size: '500 g' });
    const { before, after } = both('extract.netQuantity', null, shot(), other);
    expect(v(after)).toEqual(v(before));
  });
  it('out of stock with a price in the JSON-LD: the price should be extracted too (Publix 773)', () => {
    const s = shot({ out_of_stock_shown: true, out_of_stock_text: 'Out of stock', absence_evidence: 'Out of stock banner', availability_shown: 'OUT_OF_STOCK' });
    const { before, after } = both('extract.price', null, s, PAGE, { currency: 'USD' });
    expect(v(before)).toEqual(['FALSE_ANOMALY', 'S7_absent_confirmed']);
    expect(v(after)).toEqual(['TRUE_ANOMALY', 'J1_dom_only']);
    expect(after.reason).toMatch(/outOfStock should be true, and the available price should be extracted as well/);
    // The crawler did extract it: correct. No price anywhere (Carrefour), or 0.00 (Tesco): null stays correct.
    expect(v(both('extract.price', '6.46', s, PAGE, { currency: 'USD' }).after)).toEqual(['FALSE_ANOMALY', 'J5_dom_match']);
    for (const offers of [{ '@type': 'AggregateOffer', offerCount: 0, offers: [] }, { price: 0 }]) expect(both('extract.price', null, s, ld({ ...CREAMER, sku: '24332139', offers })).after.classification).toBe('FALSE_ANOMALY');
  });
  it('outOfStock follows the page, even when the JSON-LD still says InStock', () => {
    const s = shot({ out_of_stock_shown: true, out_of_stock_text: 'Out of stock', availability_shown: 'OUT_OF_STOCK' });
    expect(both('extract.outOfStock', 'Out of stock', s, PAGE).after.classification).toBe('FALSE_ANOMALY');
    expect(both('extract.outOfStock', false, s, PAGE).after.classification).toBe('TRUE_ANOMALY');
  });
  it('net quantity: takes the more specific value, and the JSON-LD on a tie or a difference', () => {
    expect(preferredQuantity('12 fl oz', '6 pk / 12 fl oz')).toEqual({ value: '6 pk / 12 fl oz', source: 'Screenshot' });
    expect(preferredQuantity('6 pk / 12 fl oz', '12 fl oz')).toEqual({ value: '6 pk / 12 fl oz', source: 'JSON-LD' });
    expect(preferredQuantity('64 fl oz', '64 Fluid Ounce')?.source).toBe('JSON-LD');
    expect(preferredQuantity('2 L', '6 x 12 fl oz')).toEqual({ value: '2 L', source: 'JSON-LD' });
    expect(preferredQuantity(null, '500 ml')?.source).toBe('Screenshot');
    expect(preferredQuantity(null, '6 count')).toBeNull();
    // Inside the JSON-LD: the name says more than the size.
    expect(ev('extract.netQuantity', ld({ '@type': 'Product', name: 'Zevia Cherry Cola Cans, 6 pk / 12 fl oz', sku: '24332139', size: '12 fl oz' }), { names: ['Zevia Cherry Cola Cans'] })).toMatchObject({ value: '6 pk / 12 fl oz', usable: true });
  });
  it('leaves pages that did not load, wrong products and unread screenshots alone', () => {
    for (const s of [shot({ page_loading_status: 'PARTIAL' }), shot({ website_error: 'HTTP_404' as any }), shot({ product_identity: 'MISMATCH' })]) { const { before, after } = both('extract.netQuantity', null, s, PAGE); expect(after).toEqual(before); expect(after.classification).toBe('NEEDS_MANUAL_REVIEW'); }
    const i = input('extract.netQuantity', null, shot(), { vision: null });
    expect(decide({ ...i, jsonld: ev('extract.netQuantity', PAGE) }).rule_id).not.toMatch(/^J/);
  });
  it('returns the same decision when there is no usable DOM, for null and non-null', () => {
    for (const [a, e, s] of [['extract.price', '6.46', shown('$6.46')], ['extract.price', '9.99', shown('$6.46')], ['extract.brand', null, shot()], ['extract.netQuantity', '2 L', shot()]] as const)
      for (const html of [null, '<html></html>', ld('broken')]) { const { before, after } = both(a, e, s, html); expect(after).toEqual(before); }
  });
  it('a non-null match on the screenshot stands, even when the JSON-LD differs', () => {
    const { before, after } = both('extract.price', '5.99', shown('$5.99'), PAGE, { currency: 'USD' });
    expect(after.rule_id).toBe('S6_match');
    expect(after).toEqual(before);
  });
  it('reads "16 oz" and "16 fl oz" as the same amount (Jay-C 842)', () => {
    const p = ld({ '@type': 'Product', name: 'Monster Rehab Energy Drink Multipack Cans, 4 pk / 16 fl oz', sku: '24332139' });
    expect(both('extract.netQuantity', null, shown('4x16oz'), p, {}, { names: ['Monster Rehab Energy Drink Multipack Cans'] }).after.classification).toBe('TRUE_ANOMALY');
  });
});

describe('results and AI reason', () => {
  it('writes the DOM columns to the report', () => {
    const a = both('extract.netQuantity', null, shot(), PAGE);
    const csv = reportCsv([{ id: 1, attribute: 'extract.netQuantity', issue_type: 'null-issues', classification: a.after.classification, outcome_json: JSON.stringify({ decision: a.after, jsonld: a.jsonld, screenshots: { vision: vis(shot()) } }) }]);
    for (const t of ['Screenshot Validation Result', 'DOM Validation Result', 'JSON-LD Extracted Value', 'JSON-LD Property Path', 'Screenshot Attribute Not Visible', 'DOM Mismatch', '1.42 L', 'script[0].@graph[0].size']) expect(csv).toContain(t);
  });
  it('names the validation status of each source', () => {
    const a = both('extract.netQuantity', null, shot(), PAGE), o = { decision: a.after, jsonld: a.jsonld, screenshots: { vision: vis(shot()) } };
    expect([screenshotStatus(o), domStatus(o)]).toEqual(['Screenshot Attribute Not Visible', 'DOM Mismatch']);
    const b = both('extract.price', '6.46', shown('$6.46'), PAGE, { currency: 'USD' }), p = { decision: b.after, jsonld: b.jsonld, screenshots: { vision: vis(shown('$6.46')) } };
    expect([screenshotStatus(p), domStatus(p)]).toEqual(['Screenshot Match', 'DOM Match']);
  });
  it('judges the detector\'s reason against the DOM too', () => {
    const d = { classification: 'TRUE_ANOMALY', rule_id: 'J1_dom_only' };
    const no = assessReason(parseAiReason(ABSENT), d, shot(), check(), 'brand', { value: 'Acme', agrees: false });
    expect(no.status).toBe('NOT_SUPPORTED'); expect(no.explanation).toMatch(/screenshot doesn't show one either, but the page's JSON-LD has "Acme"/);
    const ah = parseAiReason({ reasoning: 'Weight is shown.', presence: 'present', attribute_value: '265 Gram' });
    expect(assessReason(ah, { classification: 'TRUE_ANOMALY', rule_id: 'S8_displayed_not_extracted' }, shown('ca. 235 g'), null, 'net quantity').explanation).toMatch(/but it reads "ca. 235 g"/);
    const yes = parseAiReason({ reasoning: 'The brand Acme is in the HTML.', presence: 'present', attribute_value: 'Acme' });
    expect(assessReason(yes, d, shot(), check(), 'brand', { value: 'Acme', agrees: true }).status).toBe('SUPPORTED');
    expect(assessReason(yes, d, shot(), check(), 'brand', { value: 'Zeta', agrees: false }).status).toBe('NOT_VERIFIED');
  });
});

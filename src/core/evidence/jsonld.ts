// JSON-LD evidence: schema.org Product data in the archived HTML of the SAME crawl (script[type="application/ld+json"]).
// Pure parsing, no I/O. It says what the page's structured data contains, never what was displayed: core/rules/jsonld.ts
// combines it with the screenshot. A value only counts after its product is matched to the investigated one.
import { BLOCK_RE, visibleText } from './page.js';
import { attributeSpec, compareValues, containment, foldText, normalizeValue, parseQuantity, plainText, tokens, type AttrKind, type NormOpts, type NormValue } from '../compare/values.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

export type DomStatus =
  | 'DOM_MATCH'                // JSON-LD has the value and the crawler stored the same
  | 'DOM_MISMATCH'             // JSON-LD has the value and the crawler stored another one, or nothing
  | 'DOM_ATTRIBUTE_NOT_FOUND'  // JSON-LD describes this product but has no (usable) value for the attribute
  | 'DOM_UNVERIFIED'           // there is a value, but its product, variant or meaning could not be confirmed
  | 'DOM_UNAVAILABLE'          // no archived page, a block page, or no product JSON-LD on it
  | 'DOM_NOT_APPLICABLE';      // schema.org has no property for this attribute (promotion text, bullet points…)

export interface JsonLdCandidate { value: string; path: string; property: string }
export interface JsonLdEvidence {
  status: DomStatus;
  value: string | null;            // value of this product, as written in the JSON-LD (long texts are cut)
  path: string | null;             // e.g. script[0].@graph[0].offers.price
  /** The value is safe to decide on: right product, right meaning, no disagreement inside the JSON-LD. */
  usable: boolean;
  identity: { result: 'MATCH' | 'MISMATCH' | 'UNCERTAIN'; strong: boolean; basis: string };
  candidates: JsonLdCandidate[];   // everything found for this attribute on this product
  availability: string | null;     // offers.availability of the same product, to spot stale prices
  scripts: number; malformed: number; products: number;
  note: string;
}

// ---------- 1. Parsing ----------
const SCRIPT_RE = /<script\b[^>]*\btype\s*=\s*["']?\s*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/gi;

/** Parse one script body. Retries once after removing what often breaks otherwise valid blocks. */
export function parseBlock(body: string): unknown | undefined {
  const s = body.trim();
  if (!s) return undefined;
  try { return JSON.parse(s); } catch { /* try a cleaned copy */ }
  const t = s.replace(/^\s*(?:\/\*\s*)?(?:\/\/\s*)?<!\[CDATA\[(?:\s*\*\/)?/i, '').replace(/(?:\/\*\s*)?(?:\/\/\s*)?\]\]>(?:\s*\*\/)?\s*$/i, '')
    .replace(/^\s*<!--|-->\s*$/g, '').replace(/[\u0000-\u001f]+/g, ' ').replace(/,\s*([}\]])/g, '$1').replace(/;\s*$/, '');
  try { return JSON.parse(t); } catch { return undefined; }
}

export function parseJsonLd(html: string): { blocks: { index: number; data: unknown }[]; scripts: number; malformed: number } {
  const blocks: { index: number; data: unknown }[] = [];
  let i = 0, malformed = 0;
  for (const m of html.matchAll(SCRIPT_RE)) {
    const data = parseBlock(m[1]!);
    if (data === undefined) malformed++; else blocks.push({ index: i, data });
    i++;
  }
  return { blocks, scripts: i, malformed };
}

// ---------- 2. Product objects ----------
export interface LdProduct { node: Obj; path: string; related: boolean; group: LdProduct | null; variants: LdProduct[] }
/** Properties that lead to other products, not to the one the page is about. */
const RELATED_KEYS = /^(isRelatedTo|isSimilarTo|isAccessoryOrSparePartFor|isConsumableFor|itemListElement|recommendations?|itemOffered|hasPart|review|reviews)$/i;
const typesOf = (n: Obj) => arr(n['@type']).map((t) => String(t).replace(/^.*[/:]/, ''));
const isProduct = (n: Obj) => typesOf(n).some((t) => /^(Product|ProductGroup|IndividualProduct|ProductModel|SomeProducts)$/i.test(t));

export function collectProducts(blocks: { index: number; data: unknown }[]): { products: LdProduct[]; byId: Map<string, Obj> } {
  const products: LdProduct[] = [], byId = new Map<string, Obj>();
  const visit = (v: unknown, path: string, related: boolean, group: LdProduct | null, depth: number) => {
    if (depth > 12) return;
    if (Array.isArray(v)) return v.forEach((x, i) => visit(x, `${path}[${i}]`, related, group, depth + 1));
    if (!isObj(v)) return;
    // An object that only has an @id is a reference; the full node is indexed when it is met.
    if (typeof v['@id'] === 'string' && Object.keys(v).length > 1 && !byId.has(v['@id'])) byId.set(v['@id'], v);
    let me = group;
    if (isProduct(v)) {
      me = { node: v, path, related, group, variants: [] };
      products.push(me);
      if (group) group.variants.push(me);
    }
    for (const [k, x] of Object.entries(v)) if (typeof x === 'object' && x) {
      const variant = /^hasVariant$/i.test(k);
      visit(x, `${path}.${k}`, related || RELATED_KEYS.test(k), variant ? me : null, depth + 1);
    }
  };
  for (const b of blocks) visit(b.data, `script[${b.index}]`, false, null, 0);
  return { products, byId };
}

// ---------- 3. Property lookup ----------
/** Values at a dotted path. Keys are case-insensitive, arrays are followed, and @id references are resolved. */
export function lookup(node: unknown, path: string, base: string, byId: Map<string, Obj>): { raw: unknown; path: string; parent: Obj | null }[] {
  let cur: { raw: unknown; path: string; parent: Obj | null }[] = [{ raw: node, path: base, parent: null }];
  const spread = (x: { raw: unknown; path: string; parent: Obj | null }): typeof cur => (Array.isArray(x.raw) ? x.raw.flatMap((r, i) => spread({ raw: r, path: `${x.path}[${i}]`, parent: x.parent })) : [x]);
  const deref = (v: unknown) => (isObj(v) && typeof v['@id'] === 'string' && Object.keys(v).filter((k) => k !== '@type').length === 1 ? byId.get(v['@id']) ?? v : v);
  for (const key of path.split('.')) {
    cur = cur.flatMap(spread).flatMap((x) => {
      const o = deref(x.raw);
      if (!isObj(o)) return [];
      const k = Object.keys(o).find((n) => n.toLowerCase() === key.toLowerCase());
      return k === undefined ? [] : [{ raw: o[k], path: `${x.path}.${k}`, parent: o }];
    });
  }
  return cur.flatMap(spread).map((x) => ({ ...x, raw: deref(x.raw) }));
}

/** UN/CEFACT unit codes used by QuantitativeValue. */
const UNIT_CODES: Record<string, string> = { GRM: 'g', KGM: 'kg', MGM: 'mg', MLT: 'ml', CLT: 'cl', DLT: 'dl', LTR: 'l', ONZ: 'oz', LBR: 'lb', OZA: 'fl oz', GLL: 'gal', MTR: 'm', CMT: 'cm', MMT: 'mm', C62: 'count', H87: 'pcs', EA: 'each' };
/** Text of a value: a scalar, a QuantitativeValue / PropertyValue, or a named object (Brand, Organization). */
export function scalar(v: unknown): string | null {
  if (typeof v === 'string' || typeof v === 'number') { const s = plainText(v); return s && !/^(null|undefined|n\/a|none|nan)$/i.test(s) ? s : null; }
  if (!isObj(v)) return null;
  if (v['@value'] !== undefined) return scalar(v['@value']);
  if (v.value !== undefined && typeof v.value !== 'object') {
    const val = scalar(v.value), unit = scalar(v.unitText) ?? (typeof v.unitCode === 'string' ? UNIT_CODES[v.unitCode.toUpperCase()] ?? v.unitCode : null);
    return val && unit && !/[a-z]/i.test(val) ? `${val} ${unit}` : val;
  }
  return scalar(v.name) ?? scalar(v.text);
}

// ---------- 4. Attribute mapping ----------
/** One place an attribute can live. `labels` reads PropertyValue entries (additionalProperty) by their name. */
interface Source {
  path: string;
  labels?: RegExp;
  /** Extra condition on the value or its parent object; returning a string rejects the value with that reason. */
  reject?: (text: string, parent: Obj | null, c: Ctx) => string | null;
  /** Property whose meaning is close to, but not the same as, the attribute: it needs support from a direct source. */
  weak?: string;
  /** Derive the value from a longer text (quantity in a product name). */
  derive?: (text: string) => string | null;
}
interface Ctx { name: string | null; url: string | null }

const NOT_SELLING_PRICE = /ListPrice|StrikethroughPrice|MSRP|SRP|MinimumAdvertisedPrice|InvoicePrice/i;
const sellingPrice: Source['reject'] = (text, p) => (!/[1-9]/.test(text) ? 'a price of 0 is not a selling price'
  : p && NOT_SELLING_PRICE.test(String(p.priceType ?? '')) ? 'a list price, not the selling price'
  : p && p.validForMemberTier ? 'a member price' : null);
const zero: Source['reject'] = (t) => (!/[1-9]/.test(t) ? 'zero means there are no reviews' : null);

const COMMERCE_TEXT = /\b(buy|order|shop|kaufen|bestellen|bestel|koop|acheter|achetez|comprar|compra|acquista)\b[\s\S]{0,200}\b(online|delivered|delivery|click (and|&) collect|store|thuis|bezorgen|livraison|en ligne|liefer\w*|env[ií]o|consegna)\b/i;
/** A real description says more than the product's name; shop boilerplate ("Buy X online at…") is a page meta text. */
const realDescription: Source['reject'] = (t, _p, c) => {
  if (COMMERCE_TEXT.test(t.slice(0, 400)) && t.length < 400) return 'generic shop text, not a product description';
  const named = c.name ? tokens(c.name) : new Set<string>();
  const own = [...tokens(t)].filter((w) => !named.has(w) && !/\d/.test(w));
  return own.length < 6 && t.length < 150 ? 'it only repeats the product name' : null;
};

/** The quantity a product name ends with ("…Soda Cans, 6 pk / 12 fl oz", "… | 460mL"), else its only measured amount. */
export function quantityInName(name: string): string | null {
  const measured = (s: string) => parseQuantity(s).measures.some((m) => m.dim === 'mass' || m.dim === 'volume');
  const parts = name.split(/\s*[|,]\s+|\s+[-–]\s+/).map((x) => x.trim()).filter(Boolean);
  const last = parts.at(-1);
  if (parts.length > 1 && last && measured(last) && last.length <= 40) return last;
  const m = [...name.matchAll(/(?:\d+\s*[x×*]\s*)?\d+(?:[.,]\d+)?\s*(?:fl\.?\s?oz|fluid ounces?|[a-zA-Zäöü]+)\b(?:\s*[x×*]\s*\d+\b)?/gi)].map((x) => x[0]).filter(measured);
  return m.length === 1 ? m[0]! : null;
}
const netQuantity: Source['reject'] = (t) => { const n = normalizeValue('quantity', t); return n.state === 'VALUE' ? null : n.display; };

/** Attribute → schema.org properties, best source first. New retailers need no code: paths are tried on every product. */
export const JSONLD_MAP: Record<string, Source[]> = {
  'extract.name': [{ path: 'name' }],
  'extract.brand': [{ path: 'brand' }],
  'extract.manufacturer': [{ path: 'manufacturer' }, { path: 'additionalProperty', labels: /^(manufacturer|hersteller|fabricante?|fabrikant|produttore)$/i }],
  'extract.description': [{ path: 'description', reject: realDescription }],
  'extract.price': [{ path: 'offers.price', reject: sellingPrice }, { path: 'offers.priceSpecification.price', reject: sellingPrice }, { path: 'offers.offers.price', reject: sellingPrice }, { path: 'offers.lowPrice', reject: sellingPrice }, { path: 'offers.highPrice', reject: sellingPrice }],
  'extract.outOfStock': [{ path: 'offers.availability' }, { path: 'offers.offers.availability' }],
  'extract.netQuantity': [
    { path: 'size', reject: netQuantity },
    { path: 'additionalProperty', labels: /\b(net (content|contents|quantity|weight|wt)|netto-?(inhalt|gewicht|inhoud)|(contenu|poids|quantit[ée]) net(te)?|(contenido|peso) neto|(peso|contenuto) netto)\b/i, reject: netQuantity },
    { path: 'name', derive: quantityInName, reject: netQuantity },
    { path: 'weight', reject: netQuantity, weak: 'a weight can be the shipping or gross weight' },
  ],
  'extract.ingredients': [{ path: 'ingredients' }, { path: 'additionalProperty', labels: /^(ingredients?|zutaten|ingr[ée]dients?|ingredientes|ingredi[ëe]nten|ingredienti)$/i }],
  'extract.instructions': [{ path: 'additionalProperty', labels: /^(directions?( for use)?|instructions?|usage( instructions)?|how to use|anwendung|gebrauchsanweisung|mode d.emploi|gebruiksaanwijzing|modo de empleo)$/i }],
  'extract.gtin': ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8', 'ean', 'upc', 'isbn', 'offers.gtin', 'offers.gtin13'].map((path) => ({ path, reject: (t: string) => (/^\D*\d{8,14}\D*$/.test(t) ? null : 'not a valid GTIN') })),
  'extract.productNo': [{ path: 'sku' }, { path: 'productID' }, { path: 'offers.sku' }],
  'extract.groupId': [{ path: 'productGroupID' }, { path: 'inProductGroupWithID' }, { path: 'isVariantOf.productGroupID' }],
  'extract.seller': [{ path: 'offers.seller' }, { path: 'offers.offers.seller' }],
  'extract.sellerType': [{ path: 'offers.seller' }, { path: 'offers.offers.seller' }],
  'extract.video': [{ path: 'video' }, { path: 'subjectOf', reject: (_t, _p) => null }],
  'feedback.avgRating': [{ path: 'aggregateRating.ratingValue', reject: (t, p, c) => zero!(t, p, c) ?? (p && Number(p.bestRating ?? 5) !== 5 ? `rated out of ${p.bestRating}` : null) }],
  'feedback.commentCount': [{ path: 'aggregateRating.reviewCount', reject: zero }, { path: 'aggregateRating.ratingCount', reject: zero }],
  'extract.pricePerUnit': [{ path: 'offers.priceSpecification' }],
};
/** Not investigated today, listed so that adding them is a registry change only. */
export const JSONLD_EXTRA: Record<string, Source[]> = {
  'extract.imageUrl': [{ path: 'image' }, { path: 'image.url' }], 'extract.category': [{ path: 'category' }],
  'extract.currency': [{ path: 'offers.priceCurrency' }, { path: 'offers.priceSpecification.priceCurrency' }], 'extract.sku': [{ path: 'sku' }],
};
export const jsonLdSources = (attribute: string): Source[] | null => JSONLD_MAP[attribute] ?? JSONLD_EXTRA[attribute] ?? null;

/** "0.33 EUR per 100 ml" from a UnitPriceSpecification, only for a standard reference amount: some shops put the pack size there. */
function unitPriceText(v: unknown): string | null {
  if (!isObj(v) || !typesOf(v).some((t) => /UnitPriceSpecification/i.test(t)) || v.price === undefined) return null;
  const ref = isObj(v.referenceQuantity) ? v.referenceQuantity : null;
  const n = Number(ref?.value ?? 1), unit = scalar(ref?.unitText) ?? UNIT_CODES[String(ref?.unitCode ?? '').toUpperCase()];
  return ref && unit && [1, 10, 100, 1000].includes(n) ? `${v.price} ${v.priceCurrency ?? ''} per ${n} ${unit}`.replace(/\s+/g, ' ') : null;
}

// ---------- 5. Product and variant matching ----------
export interface Hero { productNo?: string | null; url?: string | null; names?: (string | null | undefined)[]; gtin?: unknown }
const idTokens = (v: string | null | undefined) => (v ? v.split(/[\s,;|]+/).flatMap((x) => { const bare = x.replace(/^[a-z]{1,3}(?=\d{5,}$)/i, ''); return bare === x ? [x] : [x, bare]; }).filter((x) => x.length >= 4) : []);
const hasToken = (hay: string, t: string) => new RegExp(`(^|[^A-Za-z0-9])0*${t.replace(/^0+(?=\d{4})/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`, 'i').test(hay);
const pathOf = (u: string) => { try { return decodeURIComponent(new URL(u, 'https://x').pathname).replace(/\/+$/, '').toLowerCase(); } catch { return ''; } };

/** Amounts named by both texts that can't be the same pack ("1.25 L" vs "2 L"). */
function sizeConflict(a: string, b: string): boolean {
  const x = normalizeValue('quantity', a), y = normalizeValue('quantity', b);
  if (x.state !== 'VALUE' || y.state !== 'VALUE') return false;
  const dims = (n: NormValue) => new Set(n.measures!.filter((m) => m.dim === 'mass' || m.dim === 'volume').map((m) => m.dim));
  return [...dims(x)].some((d) => dims(y).has(d)) && compareValues('quantity', x, y) === 'MISMATCH';
}

export function matchProduct(p: LdProduct, hero: Hero, byId: Map<string, Obj>, alone: boolean): JsonLdEvidence['identity'] {
  const vals = (path: string) => lookup(p.node, path, '', byId).map((x) => scalar(x.raw)).filter((x): x is string => !!x);
  const urls = [...vals('url'), ...vals('offers.url'), ...vals('mainEntityOfPage'), ...lookup(p.node, 'mainEntityOfPage.@id', '', byId).map((x) => String(x.raw)), ...(typeof p.node['@id'] === 'string' ? [p.node['@id']] : [])];
  const ids = [...vals('sku'), ...vals('productID'), ...vals('mpn'), ...vals('offers.sku'), ...vals('offers.url'), ...urls];
  const gtins = ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8', 'ean', 'upc'].flatMap(vals);
  const name = vals('name')[0] ?? null;
  const names = (hero.names ?? []).filter((x): x is string => !!x && x.trim().length > 2);
  // Names: the best overlap with any known name of the investigated product. Pack sizes that can't both be right mean another variant.
  let overlap: number | null = null, conflict = false;
  if (name) for (const n of names) {
    const a = tokens(n), b = tokens(name);
    if (a.size && b.size) overlap = Math.max(overlap ?? 0, containment(a, b), containment(b, a));
    if (sizeConflict(name, n)) conflict = true;
  }
  const no = idTokens(hero.productNo);
  const idHit = no.find((t) => ids.some((v) => hasToken(v, t)) || gtins.some((g) => hasToken(g, t)));
  const hg = normalizeValue('identifier', hero.gtin ?? null), pg = gtins.length ? normalizeValue('identifier', gtins.join(' ')) : null;
  const gtinCmp = pg ? compareValues('identifier', hg, pg) : null;
  // Same address, or the same product id at the end of it (Grofers: /prn//prid/670643 and /prn/raw-pressery-coconut-water/prid/670643).
  const endId = (u: string) => pathOf(u).split('/').at(-1)?.match(/^\d{5,}$/)?.[0] ?? null;
  const sameUrl = !!hero.url && pathOf(hero.url).length > 3 && urls.some((u) => pathOf(u) === pathOf(hero.url!) || (endId(u) !== null && endId(u) === endId(hero.url!)));
  if (conflict) return { result: 'MISMATCH', strong: false, basis: `the JSON-LD product "${name}" has another pack size` };
  if ((idHit || gtinCmp === 'MATCH' || sameUrl) && (overlap === null || overlap >= 0.3))
    return { result: 'MATCH', strong: true, basis: idHit ? `product number ${idHit} is in the JSON-LD` : gtinCmp === 'MATCH' ? 'same GTIN' : 'same product URL' };
  if (idHit || sameUrl) return { result: 'UNCERTAIN', strong: false, basis: `the JSON-LD names the product number or URL, but its product name "${name}" is different` };
  if (gtinCmp === 'MISMATCH' && (overlap ?? 0) < 0.8) return { result: 'MISMATCH', strong: false, basis: 'the JSON-LD has another GTIN' };
  if (overlap !== null && overlap >= 0.75) return alone ? { result: 'MATCH', strong: false, basis: `the only product in the JSON-LD, with a matching name ("${name}")` } : { result: 'UNCERTAIN', strong: false, basis: 'several products in the JSON-LD, matched by name only' };
  if (overlap !== null && overlap < 0.3) return { result: 'MISMATCH', strong: false, basis: `the JSON-LD describes another product ("${name}")` };
  return { result: 'UNCERTAIN', strong: false, basis: name ? `the JSON-LD product "${name}" could not be tied to this product` : 'the JSON-LD product has no name or number to check' };
}

// ---------- 6. Evidence for one attribute ----------
export interface JsonLdInput extends Hero, NormOpts { html: string | null; httpStatus?: number | null; attribute: string; extracted: unknown;
  /** Value read on the screenshot of the same crawl. It only settles which of several JSON-LD values is meant. */
  seen?: string | null }

/** Attributes that differ between variants: a value of the group, or of an unidentified variant, doesn't settle them. */
const VARIANT_SPECIFIC = new Set(['extract.price', 'extract.outOfStock', 'extract.netQuantity', 'extract.gtin', 'extract.productNo', 'extract.pricePerUnit', 'extract.name']);
/** Machine-format numbers ("6.46") are read with a decimal point, whatever the retailer's display format is. */
export const ldNorm = (kind: AttrKind, v: string, o: NormOpts): NormValue => normalizeValue(kind, v, { ...o, side: 'screenshot', ...(kind === 'price' && /^\d+(\.\d+)?$/.test(v) ? { decimal: '.' as const } : {}) });

/** Compare two readings of a value. "16 oz" next to "16 fl oz": shops use both for liquids, so an equal number is the same amount. */
export function sameLdValue(kind: AttrKind, a: NormValue, b: NormValue): ReturnType<typeof compareValues> {
  const r = compareValues(kind, a, b);
  if (kind !== 'quantity' || r !== 'MISMATCH') return r;
  const fluid = (n: NormValue) => normalizeValue('quantity', String(n.value).replace(/(\d\s*)(?:oz|ounces?)\b/gi, '$1fl oz'));
  return compareValues(kind, fluid(a), fluid(b));
}

/** How much a net quantity says: "6 pk / 12 fl oz" (packs and size) is more specific than "12 fl oz". 0 = no measured amount. */
export function quantityDetail(v: string | null | undefined): number {
  if (!v || normalizeValue('quantity', v).state !== 'VALUE') return 0;
  return /\d+\s*[x×*]\s*\d|\d\s*[x×*]\s*\d+\b|\d+\s*-?\s*(pk|packs?|ct|count|cans?|bottles?|pcs?|pieces?|pouches|sachets?|cartons?|st(ück|k)?|er[- ]pack)\b/i.test(v) ? 2 : 1;
}
/** Net quantity to extract: the more specific of the two; the JSON-LD when they say equally much or differ. */
export function preferredQuantity(ld: string | null, seen: string | null): { value: string; source: 'JSON-LD' | 'Screenshot' } | null {
  const l = quantityDetail(ld), s = quantityDetail(seen);
  if (!l && !s) return null;
  if (!l) return { value: seen!, source: 'Screenshot' };
  const agree = s > 0 && sameLdValue('quantity', normalizeValue('quantity', ld), normalizeValue('quantity', seen)) === 'MATCH';
  return agree && s > l ? { value: seen!, source: 'Screenshot' } : { value: ld!, source: 'JSON-LD' };
}

export function jsonLdEvidence(i: JsonLdInput): JsonLdEvidence {
  const out: JsonLdEvidence = { status: 'DOM_UNAVAILABLE', value: null, path: null, usable: false, identity: { result: 'UNCERTAIN', strong: false, basis: '' }, candidates: [], availability: null, scripts: 0, malformed: 0, products: 0, note: '' };
  const sources = jsonLdSources(i.attribute), spec = attributeSpec(i.attribute);
  if (!sources) return { ...out, status: 'DOM_NOT_APPLICABLE', note: `Product JSON-LD has no property for ${spec?.label ?? i.attribute}.` };
  if (!i.html) return { ...out, note: `The archived page of this crawl is not available${i.httpStatus ? ` (HTTP ${i.httpStatus})` : ''}.` };
  const text = visibleText(i.html);
  const { blocks, scripts, malformed } = parseJsonLd(i.html);
  const { products, byId } = collectProducts(blocks);
  Object.assign(out, { scripts, malformed, products: products.length });
  if (!products.length && BLOCK_RE.test(text.slice(0, 5000)) && text.length < 20_000) return { ...out, note: 'The archived page is a block or captcha page.' };
  const bad = malformed ? ` ${malformed} of ${scripts} JSON-LD script(s) could not be read.` : '';
  if (!products.length) return { ...out, note: `${scripts ? 'The page has JSON-LD, but no product in it.' : 'The archived page has no JSON-LD.'}${bad}` };

  // The page's own product: a variant that names our number beats its group; related products only count with a strong match.
  const main = products.filter((p) => !p.related);
  const distinct = new Set(main.filter((p) => !p.group).map((p) => foldText(scalar(p.node.name) ?? p.path)));
  const ranked = products.map((p) => ({ p, id: matchProduct(p, i, byId, distinct.size <= 1 && !p.related && !p.group) }))
    .filter((x) => !x.p.related || (x.id.result === 'MATCH' && x.id.strong));
  const score = (x: (typeof ranked)[number]) => (x.id.result === 'MATCH' ? 4 : x.id.result === 'UNCERTAIN' ? 1 : 0) + (x.id.strong ? 2 : 0) + (x.p.group && x.id.strong ? 1 : 0);
  ranked.sort((a, b) => score(b) - score(a));
  const best = ranked[0];
  if (!best) return { ...out, identity: { result: 'MISMATCH', strong: false, basis: 'only related products' }, status: 'DOM_ATTRIBUTE_NOT_FOUND', note: `The JSON-LD only lists related products.${bad}` };
  out.identity = best.id;
  const name = scalar(lookup(best.p.node, 'name', '', byId)[0]?.raw) ?? scalar(best.p.group?.node.name), ctx: Ctx = { name, url: i.url ?? null };

  // The same product can be described in several scripts: read all nodes that match equally well.
  const nodes = ranked.filter((x) => score(x) === score(best)).map((x) => x.p);
  const rejected: string[] = [];
  let weak: string | null = null;
  const read = (p: LdProduct): JsonLdCandidate[] => sources.flatMap((s) => lookup(p.node, s.path, p.path, byId).flatMap((h) => {
    let t: string | null;
    if (i.attribute === 'extract.pricePerUnit') t = unitPriceText(h.raw);
    else if (i.attribute === 'extract.video') t = isObj(h.raw) ? (typesOf(h.raw).some((x) => /VideoObject/i.test(x)) ? 'YES' : null) : typeof h.raw === 'string' && /^https?:/.test(h.raw) && s.path === 'video' ? 'YES' : null;
    else if (s.labels) t = isObj(h.raw) && s.labels.test(String(h.raw.name ?? h.raw.propertyID ?? '').trim()) ? scalar(h.raw) : null;
    else t = scalar(h.raw);
    if (t && s.derive) t = s.derive(t);
    if (!t) return [];
    const why = s.reject?.(t, h.parent, ctx);
    if (why) { rejected.push(`${s.path} ("${t.slice(0, 60)}"): ${why}`); return []; }
    if (s.weak) weak = s.weak;
    return [{ value: t.slice(0, 600), path: h.path, property: s.path }];
  }));
  let cand = nodes.flatMap(read);
  // Shared properties (brand, description) may sit on the group only.
  if (!cand.length) cand = nodes.filter((p) => p.group).flatMap((p) => read(p.group!));
  // A group without an identified variant: its variants only settle a value they all share.
  const groups = nodes.filter((p) => p.variants.length > 0);
  if (groups.length && VARIANT_SPECIFIC.has(i.attribute) && i.attribute !== 'extract.name') cand = [...cand, ...groups.flatMap((g) => g.variants.flatMap(read))];
  out.availability = nodes.flatMap((p) => ['offers.availability', 'offers.offers.availability'].flatMap((q) => lookup(p.node, q, '', byId))).map((x) => scalar(x.raw)?.replace(/^https?:\/\/schema\.org\//i, '') ?? null).find(Boolean) ?? null;
  const seen = new Set<string>();
  cand = cand.filter((c) => { const k = `${c.path}|${c.value}`; return seen.has(k) ? false : (seen.add(k), true); });
  out.candidates = cand.slice(0, 12);

  if (!cand.length) {
    const why = rejected.length ? ` Not used: ${[...new Set(rejected)].slice(0, 2).join('; ')}.` : '';
    if (best.id.result === 'MISMATCH') return { ...out, status: 'DOM_UNVERIFIED', note: `The JSON-LD can't be used: ${best.id.basis}.${bad}` };
    return { ...out, status: 'DOM_ATTRIBUTE_NOT_FOUND', note: `The product's JSON-LD has no ${spec?.label ?? i.attribute}.${why}${bad}` };
  }
  const kind = spec?.kind ?? 'short_text';
  const norm = (v: string) => ldNorm(kind, v, i);
  const same = (a: string, b: string) => foldText(a) === foldText(b) || sameLdValue(kind, norm(a), norm(b)) === 'MATCH';
  // Direct properties first; a weak one (weight) only counts when a direct one says the same.
  const weakPaths = new Set(sources.filter((s) => s.weak).map((s) => s.path));
  const direct = cand.filter((c) => !weakPaths.has(c.property));
  const onScreen = i.seen ? cand.find((c) => same(c.value, i.seen!)) : undefined;
  let pick = onScreen ?? direct[0] ?? cand[0]!;
  // Net quantity: of the JSON-LD values that agree, take the one that says most (a "size" of 12 fl oz next to a name with 6 pk / 12 fl oz).
  if (kind === 'quantity') for (const c of cand) if (same(c.value, pick.value) && quantityDetail(c.value) > quantityDetail(pick.value)) pick = c;
  const others = onScreen ? [] : direct.filter((c) => !same(c.value, pick.value));
  const onlyWeak = !onScreen && !direct.length && !(ctx.url && foldText(ctx.url).includes(foldText(pick.value)));
  Object.assign(out, { value: pick.value, path: pick.path });
  const ex = normalizeValue(kind, i.extracted ?? null, { ...i, side: 'extracted' });
  const cmp = ex.state === 'VALUE' ? cand.map((c) => sameLdValue(kind, ex, norm(c.value))) : [];
  const matched = cmp.indexOf('MATCH');
  const name_ = spec?.label ?? i.attribute;
  if (best.id.result !== 'MATCH') return { ...out, status: 'DOM_UNVERIFIED', note: `The JSON-LD has a ${name_} (${quote(pick.value)}), but ${best.id.basis}.${bad}` };
  if (matched >= 0) return { ...out, value: cand[matched]!.value, path: cand[matched]!.path, status: 'DOM_MATCH', usable: !others.length && !onlyWeak, note: `The JSON-LD has the same ${name_} (${quote(cand[matched]!.value)}); ${best.id.basis}.${bad}` };
  if (others.length && kind !== 'long_text') return { ...out, status: 'DOM_UNVERIFIED', note: `The JSON-LD disagrees with itself about the ${name_}: ${[pick, ...others].slice(0, 3).map((c) => `${quote(c.value)} (${c.property})`).join(', ')}.${bad}` };
  if (onlyWeak) return { ...out, status: 'DOM_UNVERIFIED', note: `The JSON-LD only has ${quote(pick.value)} under "${pick.property}"; ${weak}.${bad}` };
  // Texts are shortened and reworded in JSON-LD, so a different wording proves nothing about the extracted text.
  if (ex.state === 'VALUE' && !cmp.includes('MISMATCH')) return { ...out, status: 'DOM_UNVERIFIED', note: `The JSON-LD ${name_} (${quote(pick.value)}) only partly overlaps the extracted value.${bad}` };
  return { ...out, status: 'DOM_MISMATCH', usable: true, note: `The JSON-LD has the ${name_} ${quote(pick.value)}; ${best.id.basis}.${onScreen && direct.some((c) => !same(c.value, pick.value)) ? ' Another JSON-LD property has a different value; the screenshot shows this one.' : ''}${bad}` };
}
const quote = (s: string) => `"${s.length > 100 ? `${s.slice(0, 99)}…` : s}"`;

export const DOM_STATUS_LABEL: Record<DomStatus, string> = {
  DOM_MATCH: 'DOM Match', DOM_MISMATCH: 'DOM Mismatch', DOM_ATTRIBUTE_NOT_FOUND: 'DOM Attribute Not Found', DOM_UNVERIFIED: 'DOM Value Not Verified', DOM_UNAVAILABLE: 'DOM Unavailable', DOM_NOT_APPLICABLE: 'DOM Not Applicable',
};

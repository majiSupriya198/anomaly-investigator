// Attribute registry and value normalisation for the screenshot comparison.
// Each attribute has a kind; values of that kind are normalised the same way on both sides (crawler and screenshot)
// before they are compared, so formatting differences ("€10,99" vs "10.99 EUR") never decide a classification.
// The registry is the single source of truth for which attributes are supported (pipeline scope, upload filter, UI).
import { normalizePrice, pricesEqual, type DecimalSep } from '../normalize/price.js';

export type AttrKind =
  | 'price' | 'availability' | 'rating' | 'count'
  | 'unit_price' | 'quantity' | 'long_text' | 'short_text' | 'flag' | 'seller_type' | 'identifier' | 'variants';

export interface AttributeSpec {
  attribute: string;
  kind: AttrKind;
  label: string;
  /** What the vision model must look for on the screenshot. */
  visionHint: string;
  /** hero: the top of the page (buy box) is enough; full: the value usually sits further down, send the whole page in tiles. */
  region: 'hero' | 'full';
  /**
   * Whether "not shown on the screenshot" is evidence that the page has no value. False for values that often live only in
   * the DOM (JSON-LD, collapsed accordions, tabs) or below the fold: then absence on the screenshot never decides.
   */
  absenceIsEvidence: boolean;
  /** Check the archived HTML of the same crawl when the screenshot can't settle it. */
  dom: boolean;
}

const TEXT_ONLY_IN_IMAGE = 'If the text exists only inside an image (a picture of the label or packaging), set value_state ABSENT and absence_evidence "only in an image".';

export const ATTRIBUTE_SPECS: AttributeSpec[] = [
  { attribute: 'extract.price', kind: 'price', label: 'price', region: 'hero', absenceIsEvidence: true, dom: false,
    visionHint: 'The hero product\'s current selling price in the main buy box. Not loyalty points, instalment amounts, strike-through "was" prices, shipping costs or prices of other products.' },
  { attribute: 'extract.outOfStock', kind: 'availability', label: 'availability (in stock or out of stock)', region: 'hero', absenceIsEvidence: true, dom: false,
    visionHint: 'Whether the hero product can be bought: explicit "out of stock", "sold out", "unavailable" messaging or a disabled purchase button means OUT_OF_STOCK; an active add-to-cart / buy button means IN_STOCK. Put the exact message in visible_attribute_value.' },
  { attribute: 'feedback.avgRating', kind: 'rating', label: 'average star rating', region: 'hero', absenceIsEvidence: true, dom: false,
    visionHint: 'The hero product\'s average customer rating, e.g. "4.5 out of 5". "No reviews yet" or no rating widget on a fully loaded page means the rating is absent.' },
  { attribute: 'feedback.commentCount', kind: 'count', label: 'number of reviews or ratings', region: 'hero', absenceIsEvidence: true, dom: false,
    visionHint: 'The number of reviews or ratings shown next to the hero product\'s rating, e.g. "(1,234)". "No reviews yet" means the count is absent.' },
  { attribute: 'extract.pricePerUnit', kind: 'unit_price', label: 'price per unit', region: 'hero', absenceIsEvidence: true, dom: true,
    visionHint: 'The hero product\'s unit price, usually small text in brackets next to the main price, e.g. "$3.08 per 100ml", "(9,98 €/kg)", "1 kg = 9,98 €". Copy the unit-price text character by character exactly as printed, including thousands separators and the unit, even if the amount looks implausible (e.g. "(£20,250.00 / l)" for a £20 bottle): do not correct it, round it or replace it with the main price. A single price with no per-unit indicator is the main price, not the unit price.' },
  { attribute: 'extract.netQuantity', kind: 'quantity', label: 'net quantity (size with unit)', region: 'full', absenceIsEvidence: false, dom: true,
    visionHint: 'The hero product\'s net content with its measurement unit, e.g. "500 ml", "12 fl oz", "24 x 200ml", "1 kg", from the title, size selector or product details. Pack counts without a unit (e.g. "6 rolls") are not a net quantity.' },
  { attribute: 'extract.description', kind: 'long_text', label: 'product description', region: 'full', absenceIsEvidence: false, dom: true,
    visionHint: `The hero product's description from the dedicated Description section (not Highlights, Product information, Brand information or reviews). Transcribe the first ~300 visible characters exactly. ${TEXT_ONLY_IN_IMAGE}` },
  { attribute: 'extract.instructions', kind: 'long_text', label: 'usage instructions', region: 'full', absenceIsEvidence: false, dom: true,
    visionHint: `Text in a dedicated Instructions / Directions / Usage section. Transcribe the first ~300 visible characters exactly. Storage, serving and warning statements are not instructions. ${TEXT_ONLY_IN_IMAGE}` },
  { attribute: 'extract.ingredients', kind: 'long_text', label: 'ingredients', region: 'full', absenceIsEvidence: false, dom: true,
    visionHint: `Text in a dedicated Ingredients / Composition section or label. Transcribe the first ~300 visible characters exactly. Do not use the description, claims or a Material field. ${TEXT_ONLY_IN_IMAGE}` },
  { attribute: 'extract.bulletPoints', kind: 'long_text', label: 'bullet points', region: 'full', absenceIsEvidence: false, dom: true,
    visionHint: `The hero product's feature bullet points (e.g. "About this item"). Transcribe the first ~300 visible characters exactly. Points inside an image are not bullet points. ${TEXT_ONLY_IN_IMAGE}` },
  { attribute: 'extract.promotionText', kind: 'long_text', label: 'promotion text', region: 'hero', absenceIsEvidence: true, dom: false,
    visionHint: 'A promotion specific to the hero product with a concrete offer (discount, percentage, multi-buy, bundle, coupon), e.g. "-25 % vanaf 2 st". Not shipping or delivery offers, site-wide banners, sign-up / membership / loyalty offers, payment or financing offers, price qualifiers, purchase limits, competitions or "bought in last month". If no such promotion is shown, value_state ABSENT with absence_evidence "no product promotion shown".' },
  { attribute: 'extract.brand', kind: 'short_text', label: 'brand', region: 'hero', absenceIsEvidence: false, dom: true,
    visionHint: 'The hero product\'s brand as shown near the title (e.g. "Visit the Dove Store", "Brand: Dove") or in product details. Copy it exactly.' },
  { attribute: 'extract.manufacturer', kind: 'short_text', label: 'manufacturer', region: 'full', absenceIsEvidence: false, dom: true,
    visionHint: 'A name explicitly labelled as the manufacturer in the product details. Not contact, returns or EU Responsible Person details, and not the brand unless labelled manufacturer.' },
  { attribute: 'extract.name', kind: 'short_text', label: 'product name', region: 'hero', absenceIsEvidence: true, dom: false,
    visionHint: 'The hero product\'s title as displayed. Not the store or retailer name, and not a product behind an "unavailable" popup.' },
  { attribute: 'extract.seller', kind: 'short_text', label: 'seller', region: 'hero', absenceIsEvidence: false, dom: true,
    visionHint: 'Who sells the hero product, as shown in the buy box (e.g. "Sold by Amazon.com", "Sold and shipped by Walmart"). Copy the text exactly.' },
  { attribute: 'extract.sellerType', kind: 'seller_type', label: 'seller type (1P retailer / 3P marketplace seller)', region: 'hero', absenceIsEvidence: false, dom: false,
    visionHint: 'The seller of the hero product as shown in the buy box (e.g. "Sold by Amazon", "Verkoop door bol", "Sold by PakHuis.eu"). Copy the seller text exactly; the code maps it to 1P or 3P.' },
  { attribute: 'extract.sponsored', kind: 'flag', label: 'sponsored label', region: 'hero', absenceIsEvidence: true, dom: false,
    visionHint: 'Whether the hero product carries a "Sponsored" label (in any language, e.g. "Gesponsert", "Patrocinado"). Answer visible_attribute_value "YES" or "NO" with value_state DISPLAYED.' },
  { attribute: 'extract.hasRichContent', kind: 'flag', label: 'rich content (A+ / manufacturer content)', region: 'full', absenceIsEvidence: true, dom: false,
    visionHint: 'Whether the page has a rich-content module for the hero product (A+ content, "From the manufacturer", brand story with images). Buying guides, reviews, nutrition label images and promotional banners are not rich content. Answer visible_attribute_value "YES" or "NO" with value_state DISPLAYED.' },
  { attribute: 'extract.video', kind: 'flag', label: 'product video', region: 'full', absenceIsEvidence: true, dom: false,
    visionHint: 'Whether the page has an actual playable product video (e.g. a video thumbnail in the gallery with a play button). A video section heading, chat-widget icons or image thumbnails are not videos. Answer visible_attribute_value "YES" or "NO" with value_state DISPLAYED.' },
  { attribute: 'extract.gtin', kind: 'identifier', label: 'GTIN / EAN / UPC', region: 'full', absenceIsEvidence: false, dom: true,
    visionHint: 'A GTIN, EAN or UPC number shown on the page for the hero product (usually in product details). Copy the digits exactly. These are often only in the page source, so ABSENT is normal.' },
  { attribute: 'extract.productNo', kind: 'identifier', label: 'product number', region: 'hero', absenceIsEvidence: false, dom: true,
    visionHint: 'The retailer\'s product number / article number / ASIN for the hero product as shown on the page. Copy it exactly.' },
  { attribute: 'extract.groupId', kind: 'variants', label: 'variant group id', region: 'hero', absenceIsEvidence: false, dom: true,
    visionHint: 'Whether the hero product has selectable variants (size, colour, flavour or pack options shown as a selector). Answer visible_attribute_value "HAS_VARIANTS" or "NO_VARIANTS" with value_state DISPLAYED. The group id itself is not visible.' },
];

export const attributeSpec = (attribute: string | undefined | null) => ATTRIBUTE_SPECS.find((s) => s.attribute.toLowerCase() === String(attribute ?? '').toLowerCase()) ?? null;
export const SUPPORTED_ATTRIBUTES = ATTRIBUTE_SPECS.map((s) => s.attribute);

export interface NormValue {
  state: 'VALUE' | 'ABSENT' | 'UNPARSEABLE';
  value: number | string | boolean | string[] | null;
  currency?: string | null;
  alternatives?: number[];
  /** quantity / unit price: amounts in base units (g, ml, count) with their dimension. */
  measures?: { dim: 'mass' | 'volume' | 'count' | 'length'; base: number }[];
  display: string;   // normalised form shown to engineers
}

export interface NormOpts { currency?: string | null; decimal?: DecimalSep | null; side?: 'extracted' | 'screenshot'; retailer?: string | null }

const ABSENT_TEXT = /^(none|null|undefined|n\/a|nan)$/i;
const IN_STOCK = /^(in[\s_-]?stock|instock|available|false|0|no|https?:\/\/schema\.org\/instock)$/i;
const OUT_OF_STOCK = /out[\s_-]?of[\s_-]?stock|outofstock|sold[\s_-]?out|unavailable|not available|discontinued|ausverkauft|nicht verfügbar|niet leverbaar|uitverkocht|épuisé|rupture|agotado|esaurito|^true$|^1$|^yes$/i;
const ABS: NormValue = { state: 'ABSENT', value: null, display: 'absent' };

/** Number from a locale-formatted string: "4,5 von 5" → 4.5, "(1.234)" → 1234 for counts. */
function parseNumber(s: string, integer: boolean): number | null {
  const m = s.match(/\d[\d.,\s'’]*(?:[kK]\b)?/);
  if (!m) return null;
  let t = m[0].replace(/[\s'’]/g, '');
  const k = /[kK]$/.test(t);
  t = t.replace(/[kK]$/, '');
  if (integer && !k) t = t.replace(/[.,]/g, '');
  else t = t.replace(/,(?=\d{1,2}$)/, '.').replace(/,/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? (k ? Math.round(n * 1000) : n) : null;
}

/** Plain text of a crawler value: JSON arrays joined, HTML tags and entities removed. */
export function plainText(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  let v: unknown = raw;
  if (typeof v === 'string' && /^\s*\[/.test(v)) { try { v = JSON.parse(v); } catch { /* not JSON */ } }
  if (Array.isArray(v)) v = v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' \n ');
  return String(v).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
}

/** Lower-case, accents and punctuation removed, single spaces. */
export function foldText(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[®™©]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Word tokens (≥3 chars); scripts without spaces (Thai, CJK) fall back to character bigrams. */
export function tokens(s: string): Set<string> {
  const f = foldText(s);
  const words = f.split(' ').filter((w) => w.length >= 3);
  if (words.length >= 3 || /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\d\s]*$/u.test(f)) return new Set(words);
  const compact = f.replace(/\s+/g, '');
  const out = new Set<string>();
  for (let i = 0; i + 1 < compact.length; i++) out.add(compact.slice(i, i + 2));
  return out;
}

/** Share of `a`'s tokens that also occur in `b`. */
export function containment(a: Set<string>, b: Set<string>): number {
  if (!a.size) return 0;
  let n = 0; for (const t of a) if (b.has(t)) n++;
  return n / a.size;
}

// ---- Units ----
type Dim = 'mass' | 'volume' | 'count' | 'length';
const UNITS: [RegExp, Dim, number][] = [
  [/^(mg|milligrams?|milligramm)$/, 'mass', 0.001], [/^(g|gr|grs?|grams?|gramm|grammes?|gramos?|gramas?|grammi)$/, 'mass', 1], [/^(kg|kgs|kilo|kilos|kilograms?|kilogramm|kilogrammes?|kilogramos?|quilogramas?|quilos?|chilogramm[oi])$/, 'mass', 1000],
  [/^(oz|ounces?|onzas?)$/, 'mass', 28.3495], [/^(lb|lbs|pounds?)$/, 'mass', 453.592],
  [/^(ml|milliliters?|millilitres?|milliliter|mililitros?|cl|centilit\w*)$/, 'volume', 1], [/^(dl|decilit\w*)$/, 'volume', 100], [/^(l|lt|ltr|liters?|litres?|liter|litros?|litri)$/, 'volume', 1000],
  [/^(fl ?oz|fluid ?ounces?)$/, 'volume', 29.5735], [/^(gal|gallons?)$/, 'volume', 3785.41],
  [/^(ct|count|counts|pcs?|pieces?|st|stk|stuck|stück|units?|un|uds?|unidad(es)?|each|ea|tabs?|tablets?|capsules?|sheets?|rolls?|pack|pk)$/, 'count', 1],
  [/^(mm)$/, 'length', 0.1], [/^(cm)$/, 'length', 1], [/^(m|meters?|metres?)$/, 'length', 100],
];
function unitOf(u: string): [Dim, number] | null {
  const k = u.toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
  if (k === 'cl') return ['volume', 10];
  for (const [re, d, f] of UNITS) if (re.test(k)) return [d, f];
  return null;
}
const UNIT_RE = '(fl\\.? ?oz|fluid ?ounces?|[a-zA-Zäöüß]+\\.?)';

/** All measured amounts in a quantity string, plus count × size totals: "24 x 200ml" → 200 ml and 4800 ml. */
export function parseQuantity(raw: string): { measures: { dim: Dim; base: number }[]; bare: boolean } {
  const s = raw.replace(/(\d),(\d)/g, '$1.$2');
  const measures: { dim: Dim; base: number }[] = [];
  const re = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${UNIT_RE}`, 'gi');
  for (const m of s.matchAll(re)) {
    const u = unitOf(m[2]!); if (!u) continue;
    const base = Number(m[1]) * u[1];
    measures.push({ dim: u[0], base });
    // multipack: "24 x 200ml" / "2 × 250 g" / "6/330ml"
    const before = s.slice(0, m.index).match(/(\d+)\s*[x×*\/]\s*$/i);
    if (before && u[0] !== 'count') measures.push({ dim: u[0], base: base * Number(before[1]) });
    const after = s.slice(m.index! + m[0].length).match(/^\s*[x×*]\s*(\d+)(?!\s*[a-zA-Z])/);
    if (after && u[0] !== 'count') measures.push({ dim: u[0], base: base * Number(after[1]) });
  }
  // "oz" next to a liquid unit elsewhere may be fluid ounces: keep both readings.
  if (measures.some((x) => x.dim === 'volume')) for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*oz\b/gi)) measures.push({ dim: 'volume', base: Number(m[1]) * 29.5735 });
  return { measures, bare: !measures.length && /\d/.test(s) };
}

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.011, Math.abs(b) * 0.01);

/** Unit price: "$3.08 per 100ml", "(9,98 €/kg)", "1 kg = 9,98 €" → price per base unit. */
function parseUnitPrice(raw: string, currency: string | null, decimal: DecimalSep | null): NormValue {
  const s = raw.trim();
  let unitPart: string | null = null, pricePart = s;
  const per = s.match(/^(.*?)(?:\/|\bper\b|\bpro\b|\bpar\b|\bpor\b|\bal\b)\s*(.+)$/i);
  const eq = s.match(/^\s*([\d.,]*\s*[a-zA-Zäöüß. ]+?)\s*=\s*(.+)$/);
  if (eq && unitOf(eq[1]!.replace(/[\d.,\s]/g, '')) ) { unitPart = eq[1]!; pricePart = eq[2]!; }
  else if (per) { pricePart = per[1]!; unitPart = per[2]!; }
  const p = normalizePrice(pricePart.replace(/[()]/g, ''), currency, decimal);
  if (p.kind !== 'value' && p.kind !== 'zero') return { state: 'UNPARSEABLE', value: s, display: `unparseable "${s}"` };
  const um = unitPart?.replace(/[()]/g, '').trim().match(new RegExp(`^(\\d+(?:[.,]\\d+)?)?\\s*${UNIT_RE}`));
  const u = um ? unitOf(um[2]!) : null;
  if (!u) return { state: 'UNPARSEABLE', value: s, display: `no per-unit indicator in "${s}"` }; // a bare price is the main price, not a unit price
  const qty = um![1] ? Number(um![1].replace(',', '.')) : 1;
  const perBase = p.amount! / (qty * u[1]);
  return { state: 'VALUE', value: p.amount!, currency: p.currency, alternatives: p.alternatives, measures: [{ dim: u[0], base: perBase }],
    display: `${p.amount!.toFixed(2)}${p.currency ? ` ${p.currency}` : ''} / ${qty === 1 ? '' : qty}${um![2]!.toLowerCase()}` };
}

/** Seller text → 1P (the retailer itself) or 3P. */
export function sellerTypeOf(raw: string, retailer: string | null): '1P' | '3P' | null {
  const s = raw.trim();
  if (/^1p$/i.test(s) || /first[\s-]?party/i.test(s)) return '1P';
  if (/^3p$/i.test(s) || /third[\s-]?party|marketplace/i.test(s)) return '3P';
  const token = foldText((retailer ?? '').split('-')[0] ?? '').replace(/\s/g, '');
  if (!token || !s) return null;
  return foldText(s).replace(/\s/g, '').includes(token) ? '1P' : '3P';
}

const BRAND_NOISE = /\b(visit the|store|brand|marke|marca|marque|merk|by|von|de la marque|shop)\b/g;
const isJunk = (s: string) => !/[\p{L}\p{N}]/u.test(s);

/**
 * Normalise one value of an attribute kind.
 * `side` matters for availability: the crawler stores the out-of-stock message when it detects one and null
 * otherwise, so on the crawler side null means "not out of stock" and any other text means "out of stock".
 */
export function normalizeValue(kind: AttrKind, raw: unknown, opts: NormOpts = {}): NormValue {
  if (kind === 'price') {
    const p = normalizePrice(raw, opts.currency ?? null, opts.decimal ?? null);
    if (p.kind === 'missing' || p.kind === 'null' || p.kind === 'empty') return ABS;
    if (p.kind === 'unparseable') return { state: 'UNPARSEABLE', value: String(raw), display: `unparseable "${String(raw)}"` };
    return { state: 'VALUE', value: p.amount, currency: p.currency, alternatives: p.alternatives, display: `${p.amount!.toFixed(2)}${p.currency ? ` ${p.currency}` : ''}${p.alternatives?.length ? ` (or ${p.alternatives.map((a) => a.toFixed(2)).join(', ')})` : ''}` };
  }
  if (kind === 'availability') {
    if (raw === undefined) return { state: 'ABSENT', value: null, display: 'unknown' };
    if (raw === true) return { state: 'VALUE', value: 'OUT_OF_STOCK', display: 'OUT_OF_STOCK' };
    if (raw === false || raw === null) return opts.side === 'extracted' ? { state: 'VALUE', value: 'IN_STOCK', display: 'IN_STOCK (not flagged out of stock)' } : { state: 'ABSENT', value: null, display: 'unknown' };
    const s = String(raw).trim();
    if (s === '' || ABSENT_TEXT.test(s)) return opts.side === 'extracted' ? { state: 'VALUE', value: 'IN_STOCK', display: 'IN_STOCK (not flagged out of stock)' } : { state: 'ABSENT', value: null, display: 'unknown' };
    if (/^unknown$/i.test(s)) return { state: 'ABSENT', value: null, display: 'unknown' };
    if (IN_STOCK.test(s)) return { state: 'VALUE', value: 'IN_STOCK', display: 'IN_STOCK' };
    if (OUT_OF_STOCK.test(s) || opts.side === 'extracted') return { state: 'VALUE', value: 'OUT_OF_STOCK', display: 'OUT_OF_STOCK' };
    return { state: 'UNPARSEABLE', value: s, display: `unparseable "${s}"` };
  }
  if (kind === 'rating' || kind === 'count') {
    if (raw === undefined || raw === null) return ABS;
    if (typeof raw === 'number') return Number.isFinite(raw) ? { state: 'VALUE', value: raw, display: String(raw) } : { state: 'UNPARSEABLE', value: String(raw), display: 'unparseable' };
    const s = String(raw).trim();
    if (s === '' || ABSENT_TEXT.test(s) || /no (reviews|ratings)|keine bewertungen|geen reviews|aucun avis/i.test(s)) return ABS;
    const n = parseNumber(s, kind === 'count');
    return n === null ? { state: 'UNPARSEABLE', value: s, display: `unparseable "${s}"` } : { state: 'VALUE', value: n, display: String(n) };
  }

  // New kinds: shared absent handling (null, "", "null", punctuation only such as ",").
  if (raw === undefined || raw === null) return ABS;
  if (kind === 'flag') {
    if (typeof raw === 'boolean') return { state: 'VALUE', value: raw, display: raw ? 'yes' : 'no' };
    const s = String(raw).trim();
    if (s === '' || ABSENT_TEXT.test(s)) return ABS;
    if (/^(true|yes|y|1|present|shown)$/i.test(s)) return { state: 'VALUE', value: true, display: 'yes' };
    if (/^(false|no|n|0|not present|not shown|none)$/i.test(s)) return { state: 'VALUE', value: false, display: 'no' };
    if (/sponsor|gesponsert|patrocinad|sponsoris|gesponsord/i.test(s)) return { state: 'VALUE', value: true, display: 'yes' }; // localized label extracted as the value
    return { state: 'UNPARSEABLE', value: s, display: `unparseable "${s}"` };
  }
  const text = plainText(raw);
  if (text === '' || ABSENT_TEXT.test(text) || isJunk(text)) return ABS;

  switch (kind) {
    case 'unit_price': return parseUnitPrice(text, opts.currency ?? null, opts.decimal ?? null);
    case 'quantity': {
      const q = parseQuantity(text);
      if (!q.measures.length) return { state: 'UNPARSEABLE', value: text, display: q.bare ? `"${text}" has no measurement unit` : `unparseable "${text}"` };
      // Team rule: pack sizes and item counts (packs, rolls, "5 count") are quantities of items, not a net quantity.
      if (q.measures.every((m) => m.dim === 'count')) return { state: 'UNPARSEABLE', value: text, display: `"${text}" is an item count, not a net quantity` };
      return { state: 'VALUE', value: text, measures: q.measures, display: q.measures.map((m) => `${+m.base.toFixed(2)}${m.dim === 'mass' ? 'g' : m.dim === 'volume' ? 'ml' : m.dim === 'length' ? 'cm' : ' ct'}`).join(' / ') };
    }
    case 'long_text': return { state: 'VALUE', value: text, display: text.length > 120 ? `${text.slice(0, 117)}…` : text };
    case 'short_text': {
      const f = foldText(text).replace(BRAND_NOISE, ' ').replace(/\s+/g, ' ').trim();
      return f ? { state: 'VALUE', value: f, display: f } : ABS;
    }
    case 'seller_type': {
      const t = sellerTypeOf(text, opts.retailer ?? null);
      return t ? { state: 'VALUE', value: t, display: `${t}${/^[13]p$/i.test(text) ? '' : ` ("${text}")`}` } : { state: 'UNPARSEABLE', value: text, display: `unparseable "${text}"` };
    }
    case 'identifier': {
      const ids = text.split(/[\s,;|]+/).map((x) => x.replace(/[^A-Za-z0-9]/g, '').toUpperCase()).filter(Boolean).map((x) => (/^\d{8,14}$/.test(x) ? x.padStart(14, '0') : x));
      return ids.length ? { state: 'VALUE', value: [...new Set(ids)], display: ids.length > 3 ? `${ids.slice(0, 3).join(' ')} … (${ids.length})` : ids.join(' ') } : ABS;
    }
    case 'variants': {
      if (/^has[_ ]?variants$/i.test(text)) return { state: 'VALUE', value: 'HAS_VARIANTS', display: 'has variants' };
      if (/^no[_ ]?variants$/i.test(text)) return { state: 'VALUE', value: 'NO_VARIANTS', display: 'no variants' };
      return { state: 'VALUE', value: text, display: text }; // an extracted group id
    }
  }
  return { state: 'UNPARSEABLE', value: text, display: `unparseable "${text}"` };
}

/** MATCH / MISMATCH when both sides have a value; UNCERTAIN when text overlap is in between; null when not comparable. */
export function compareValues(kind: AttrKind, a: NormValue, b: NormValue): 'MATCH' | 'MISMATCH' | 'UNCERTAIN' | null {
  if (a.state !== 'VALUE' || b.state !== 'VALUE') return null;
  switch (kind) {
    case 'price': {
      const eq = pricesEqual({ kind: 'value', amount: a.value as number, currency: a.currency ?? null, raw: null, flags: [], alternatives: a.alternatives },
        { kind: 'value', amount: b.value as number, currency: b.currency ?? null, raw: null, flags: [], alternatives: b.alternatives });
      return eq ? 'MATCH' : 'MISMATCH';
    }
    case 'availability': case 'flag': case 'seller_type': case 'count': return a.value === b.value ? 'MATCH' : 'MISMATCH';
    case 'rating': return Math.abs((a.value as number) - (b.value as number)) <= 0.05 ? 'MATCH' : 'MISMATCH'; // ratings are shown rounded to one decimal
    case 'unit_price': {
      if (a.currency && b.currency && a.currency !== b.currency) return 'MISMATCH';
      const ma = a.measures![0]!, mb = b.measures![0]!;
      if (ma.dim !== mb.dim) return 'MISMATCH';
      return Math.abs(ma.base - mb.base) <= Math.abs(mb.base) * 0.015 ? 'MATCH' : 'MISMATCH';
    }
    case 'quantity': {
      const ok = a.measures!.some((x) => b.measures!.some((y) => x.dim === y.dim && near(x.base, y.base)));
      return ok ? 'MATCH' : 'MISMATCH';
    }
    case 'identifier': {
      const A = new Set(a.value as string[]), B = b.value as string[];
      return B.some((x) => A.has(x)) ? 'MATCH' : 'MISMATCH';
    }
    case 'short_text': {
      const x = a.value as string, y = b.value as string;
      if (x === y || (Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x)))) return 'MATCH';
      const tx = new Set(x.split(' ')), ty = new Set(y.split(' '));
      const inter = [...tx].filter((t) => ty.has(t)).length, jac = inter / new Set([...tx, ...ty]).size;
      return jac >= 0.75 ? 'MATCH' : jac <= 0.25 ? 'MISMATCH' : 'UNCERTAIN';
    }
    case 'long_text': {
      // a = extracted (full text), b = screenshot (a visible excerpt). Repeated or extra DOM content in the extraction is fine.
      const E = tokens(a.value as string), S = tokens(b.value as string);
      if (S.size < 3 || E.size < 1) return 'UNCERTAIN';
      const shotInExtracted = containment(S, E), extractedInShot = containment(E, S);
      if (shotInExtracted >= 0.7 || (E.size <= 12 && extractedInShot >= 0.8)) return 'MATCH';
      if (shotInExtracted <= 0.25 && extractedInShot <= 0.25 && S.size >= 6) return 'MISMATCH';
      return 'UNCERTAIN';
    }
    case 'variants': return null; // handled by the decision rules (variant selector vs group id)
  }
  return null;
}

/** Normalised raw strings equal → the crawler copied the page faithfully, even if the value doesn't parse. */
export function rawEqual(a: unknown, b: unknown): boolean {
  const s = (v: unknown) => (v === null || v === undefined ? '' : plainText(v).toLowerCase());
  const x = s(a), y = s(b);
  return x !== '' && x === y;
}

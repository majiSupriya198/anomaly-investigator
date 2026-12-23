// DOM evidence from the crawler's archived HTML of the SAME crawl, for attributes that are often present in the page
// but not visible on the screenshot (GTIN in JSON-LD, description in a collapsed accordion, brand in product details).
// Pure parsing, no I/O. Decisions built on it are capped below auto: it shows what the server sent, not what was rendered.
import { visibleText, BLOCK_RE } from './page.js';
import { normalizeValue, compareValues, foldText, plainText, tokens, containment, type AttrKind, type NormValue } from '../compare/values.js';

export interface DomEvidence {
  page_ok: boolean;
  page_state: 'OK' | 'BLOCKED' | 'EMPTY' | 'UNAVAILABLE';
  /** Identifiers: which extracted ids occur in the HTML. Text: share of the extracted text's tokens found in the DOM text. */
  extracted_found: string[] | null;
  extracted_missing: string[] | null;
  text_containment: number | null;
  /** Identifier values in schema.org structured data (gtin*, ean, upc, isbn, sku) or microdata. */
  structured_ids: string[];
  /** Unit price: every unit-price text found in the page (normalised display), when the attribute is a unit price. */
  unit_prices?: string[];
  note: string;
}

const ID_KEYS = /^(gtin8|gtin12|gtin13|gtin14|gtin|ean|ean13|upc|isbn|mpn)$/i;

function jsonLd(html: string): unknown[] {
  const out: unknown[] = [];
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { out.push(JSON.parse(m[1]!.trim())); } catch { /* malformed block */ }
  }
  return out;
}

function structuredIds(html: string): string[] {
  const ids = new Set<string>();
  const visit = (o: unknown) => {
    if (Array.isArray(o)) return o.forEach(visit);
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (ID_KEYS.test(k) && (typeof v === 'string' || typeof v === 'number')) ids.add(String(v));
      else if (v && typeof v === 'object') visit(v);
    }
  };
  jsonLd(html).forEach(visit);
  for (const m of html.matchAll(/itemprop=["'](gtin\d*|ean|upc)["'][^>]*content=["']([^"']+)["']/gi)) ids.add(m[2]!);
  for (const m of html.matchAll(/content=["']([^"']+)["'][^>]*itemprop=["'](gtin\d*|ean|upc)["']/gi)) ids.add(m[1]!);
  return [...ids].map((x) => x.replace(/\D/g, '')).filter((x) => x.length >= 8).map((x) => x.padStart(14, '0'));
}

/** Text of the whole DOM, including hidden/collapsed sections and JSON-LD string values (descriptions often live there). */
function domText(html: string): string {
  const strings: string[] = [];
  const visit = (o: unknown) => { if (typeof o === 'string') strings.push(o); else if (Array.isArray(o)) o.forEach(visit); else if (o && typeof o === 'object') Object.values(o).forEach(visit); };
  jsonLd(html).forEach(visit);
  return `${visibleText(html)} ${strings.join(' ')}`;
}

/** Whether a text occurs in the page source (visible, hidden or structured data). Long texts match on word overlap. */
export function textInSource(html: string, text: string): boolean {
  const want = foldText(plainText(text)), have = foldText(domText(html));
  if (!want) return false;
  if (` ${have} `.includes(` ${want} `)) return true;
  return want.length > 60 && containment(tokens(want), tokens(have)) >= 0.85;
}

/** A bullet character in front of an item, or at least two dash-led items. An ordinary dash or "&" in a sentence is not a marker. */
const hasMarker = (s: string) => /(^|\s)[•●○▪■◦‣∙✓✔✦➤►*]\s*\S/u.test(s) || (s.match(/(^|\s)[-–]\s+\S/g)?.length ?? 0) >= 2;

/**
 * How the page source marks up a text. Bullet points need a marker: LIST = real list items, MARKED = bullet characters in the
 * text, PARAGRAPH = one plain text block without markers, LINES = separate elements without list markup (a marker could still
 * come from styling, so the screenshot decides), null = not found.
 */
export function textMarkup(html: string, text: string): 'LIST' | 'MARKED' | 'PARAGRAPH' | 'LINES' | null {
  const want = tokens(plainText(text));
  if (want.size < 3) return null;
  const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, ' ');
  const nodes = [...body.matchAll(/((?:<[^>]+>\s*)+)([^<]{3,})/g)].map((m) => ({ tags: m[1]!, raw: plainText(m[2]!), text: tokens(plainText(m[2]!)) }));
  const inItem = (n: { tags: string }) => /<li\b[^>]*>(?:\s*<(?!\/)[^>]+>)*\s*$/i.test(n.tags);
  const whole = nodes.filter((n) => containment(want, n.text) >= 0.9);
  if (whole.length) return whole.some(inItem) ? 'LIST' : whole.some((n) => hasMarker(n.raw)) ? 'MARKED' : 'PARAGRAPH';
  const parts = nodes.filter((n) => n.text.size >= 1 && containment(n.text, want) >= 0.9);
  const found = new Set(parts.flatMap((n) => [...n.text]));
  return parts.length >= 2 && containment(want, found) >= 0.8 ? (parts.filter(inItem).length >= 2 ? 'LIST' : parts.filter((n) => hasMarker(n.raw)).length >= 2 ? 'MARKED' : 'LINES') : null;
}

const STRUCTURED_KEYS: Record<string, string> = { 'extract.description': 'description', 'extract.brand': 'brand', 'extract.manufacturer': 'manufacturer' };
/** The product's own schema.org value for an attribute, when the page's structured data has one. Related products are ignored. */
export function structuredValue(html: string, attribute: string): string | null {
  const key = STRUCTURED_KEYS[attribute];
  if (!key) return null;
  const top = jsonLd(html).flatMap((b) => (Array.isArray(b) ? b : [b])).flatMap((b: any) => (Array.isArray(b?.['@graph']) ? b['@graph'] : [b])).map((b: any) => b?.mainEntity ?? b);
  for (const p of top as any[]) {
    if (!/Product/.test(String(p?.['@type'] ?? ''))) continue;
    const v = p[key], s = plainText(typeof v === 'object' && v !== null ? (v as any).name ?? '' : v);
    if (s && !/^(null|undefined|n\/a)$/i.test(s)) return s.slice(0, 300);
  }
  return null;
}

// Unit-price fragments: "(£20,250.00 / l)", "9,98 €/kg", "$3.08 per 100ml", "1 kg = 9,98 €".
const UNIT_PRICE_RE = /(?:[£€$]\s?\d[\d.,]*|\d[\d.,]*\s?(?:[£€$]|EUR|GBP|USD))\s*(?:\/|per\b|pro\b|par\b|por\b)\s*\d*[.,]?\d*\s*[A-Za-zäöüß]{1,6}\.?|\d+(?:[.,]\d+)?\s?[A-Za-z]{1,3}\s?=\s?(?:[£€$]\s?\d[\d.,]*|\d[\d.,]*\s?[£€$])/gi;

function unitPriceEvidence(html: string, extracted: unknown, opts: { currency?: string | null; decimal?: ',' | '.' | null }) {
  const ex = normalizeValue('unit_price', extracted ?? null, opts);
  const found = new Map<string, NormValue>();
  for (const m of domText(html).matchAll(UNIT_PRICE_RE)) {
    const n = normalizeValue('unit_price', m[0].trim(), opts);
    if (n.state === 'VALUE' && !found.has(n.display)) found.set(n.display, n);
  }
  const all = [...found.values()];
  const match = ex.state === 'VALUE' && all.some((n) => compareValues('unit_price', ex, n) === 'MATCH');
  return { ex, all, match };
}

export function domEvidence(html: string | null, status: number | null, kind: AttrKind, extracted: unknown, opts: { currency?: string | null; decimal?: ',' | '.' | null } = {}): DomEvidence {
  const base = { extracted_found: null, extracted_missing: null, text_containment: null, structured_ids: [] as string[] };
  if (!html) return { ...base, page_ok: false, page_state: 'UNAVAILABLE', note: `archived page not available (HTTP ${status ?? '?'})` };
  const text = visibleText(html);
  if (BLOCK_RE.test(text.slice(0, 5000)) && text.length < 20_000) return { ...base, page_ok: false, page_state: 'BLOCKED', note: 'archived page is a block / captcha page' };
  if (text.length < 500) return { ...base, page_ok: false, page_state: 'EMPTY', note: 'archived page has almost no text' };

  if (kind === 'identifier' || kind === 'variants') {
    const ids = kind === 'variants' ? [plainText(extracted)].filter(Boolean) : ((normalizeValue('identifier', extracted).value as string[] | null) ?? []);
    const flat = html.replace(/\s+/g, ' ');
    const found: string[] = [], missing: string[] = [];
    for (const id of ids) {
      const bare = id.replace(/^0+(?=\d{8,})/, ''); // GTINs are padded to 14 digits for comparison; the page may show 12 or 13
      const re = new RegExp(`(^|[^A-Za-z0-9])0*${bare.replace(/[^A-Za-z0-9]/g, '')}([^A-Za-z0-9]|$)`, 'i');
      (re.test(flat) ? found : missing).push(id);
    }
    const structured = kind === 'identifier' ? structuredIds(html) : [];
    return { ...base, page_ok: true, page_state: 'OK', extracted_found: found, extracted_missing: missing, structured_ids: structured,
      note: `${found.length}/${ids.length} extracted value(s) in the archived HTML${structured.length ? `; structured data ids: ${structured.slice(0, 5).join(' ')}` : ''}` };
  }
  if (kind === 'unit_price') {
    const { ex, all, match } = unitPriceEvidence(html, extracted, opts);
    if (ex.state !== 'VALUE') return { ...base, page_ok: true, page_state: 'OK', unit_prices: all.map((n) => n.display), note: `extracted value is not a unit price; page has ${all.length} unit price(s)` };
    return { ...base, page_ok: true, page_state: 'OK', extracted_found: match ? [ex.display] : [], extracted_missing: match ? [] : [ex.display], unit_prices: all.map((n) => n.display).slice(0, 10),
      note: `${match ? 'the extracted unit price occurs' : 'the extracted unit price does not occur'} in the archived page${all.length ? ` (unit prices on the page: ${all.slice(0, 4).map((n) => n.display).join('; ')})` : ' (no unit prices found)'}` };
  }
  // Text-like values: how much of the extracted text exists anywhere in the DOM (visible, hidden or JSON-LD).
  const ex = plainText(extracted);
  if (!ex) return { ...base, page_ok: true, page_state: 'OK', note: 'nothing extracted to look for' };
  const E = tokens(ex.slice(0, 1500)), D = tokens(domText(html));
  const c = containment(E, D);
  return { ...base, page_ok: true, page_state: 'OK', text_containment: Math.round(c * 100) / 100, note: `${Math.round(c * 100)}% of the extracted text occurs in the archived page DOM` };
}

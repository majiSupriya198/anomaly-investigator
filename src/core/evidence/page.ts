// Archived-page evidence (the crawler's own .html snapshot). Pure parsing, no I/O.
// This is not visual evidence: it shows what the server sent, not what was rendered, so decisions built on it alone are capped below auto.

export interface JsonLdOffer { productId: string | null; url: string | null; price: string | null; currency: string | null; availability: string | null }
export interface PageEvidence {
  url: string | null;
  http_status: number | null;
  page_state: 'OK' | 'BLOCKED' | 'EMPTY' | 'UNAVAILABLE';
  blocked_marker: string | null;
  title: string | null;
  text_chars: number;
  product_number_in_page: boolean | null;
  oos_phrases_found: { phrase: string; snippet: string }[];
  jsonld: { found: boolean; hero_offer: JsonLdOffer | null; offers_for_other_products: number };
}

export const BLOCK_RE = /(captcha|are you a (robot|human)|verify (that )?you are (a )?human|access denied|pardon our interruption|request blocked|unusual traffic|attention required|bot detection)/i;

// Generic, language-level availability phrases. Retailer-specific phrases come from config.
export const GENERIC_OOS_PHRASES = [
  'out of stock', 'sold out', 'currently unavailable', 'no longer available', 'temporarily unavailable',
  'niet leverbaar', 'tijdelijk uitverkocht', 'uitverkocht',
  'ausverkauft', 'nicht verfügbar', 'derzeit nicht lieferbar', 'nicht lieferbar',
  'agotado', 'no disponible', 'épuisé', 'rupture de stock', 'indisponible', 'esaurito', 'non disponibile', 'brak w magazynie',
];

export function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>|<template[\s\S]*?<\/template>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ') // quoted attributes may contain '>' (e.g. Tailwind [&>button])
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&euro;/g, '€')
    .replace(/\s+/g, ' ')
    .trim();
}

function jsonLdBlocks(html: string): unknown[] {
  const out: unknown[] = [];
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { out.push(JSON.parse(m[1].trim())); } catch { /* malformed block: ignore */ }
  }
  return out;
}

/** Collect schema.org Product offers. The hero offer must name the product number (productID/sku/url); others are related products. */
export function offersFromJsonLd(blocks: unknown[]): JsonLdOffer[] {
  const res: JsonLdOffer[] = [];
  const visit = (o: unknown) => {
    if (Array.isArray(o)) return o.forEach(visit);
    if (!o || typeof o !== 'object') return;
    const r = o as Record<string, unknown>;
    const type = String(r['@type'] ?? '');
    if (/Product/.test(type) && r.offers && typeof r.offers === 'object') {
      const offs = Array.isArray(r.offers) ? r.offers : [r.offers];
      for (const of of offs as Record<string, unknown>[]) {
        if (String(of['@type'] ?? '') === 'AggregateOffer') continue;
        res.push({
          productId: String(r.productID ?? r.sku ?? r['@id'] ?? '') || null,
          url: typeof r.url === 'string' ? r.url : typeof of.url === 'string' ? of.url : null,
          price: of.price != null ? String(of.price) : null,
          currency: of.priceCurrency != null ? String(of.priceCurrency) : null,
          availability: of.availability != null ? String(of.availability).replace(/^https?:\/\/schema\.org\//, '') : null,
        });
      }
    }
    for (const [k, v] of Object.entries(r)) if (k !== 'offers' && typeof v === 'object') visit(v);
  };
  blocks.forEach(visit);
  return res;
}

export function parsePage(html: string | null, opts: { url: string | null; status: number | null; productNo?: string | null; oosPhrases?: string[] }): PageEvidence {
  const empty: PageEvidence = { url: opts.url, http_status: opts.status, page_state: 'UNAVAILABLE', blocked_marker: null, title: null, text_chars: 0, product_number_in_page: null, oos_phrases_found: [], jsonld: { found: false, hero_offer: null, offers_for_other_products: 0 } };
  if (!html) return empty;
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim().slice(0, 200) ?? null;
  const text = visibleText(html);
  const blocked = BLOCK_RE.exec(`${title ?? ''} ${text.slice(0, 3000)}`);
  const lower = text.toLowerCase();
  const phrases = [...new Set([...(opts.oosPhrases ?? []), ...GENERIC_OOS_PHRASES].map((p) => p.toLowerCase()))];
  const found: PageEvidence['oos_phrases_found'] = [];
  for (const p of phrases) {
    const i = lower.indexOf(p);
    if (i >= 0 && !found.some((f) => f.phrase.includes(p))) found.push({ phrase: p, snippet: text.slice(Math.max(0, i - 80), i + p.length + 80) });
  }
  const offers = offersFromJsonLd(jsonLdBlocks(html));
  const pn = opts.productNo ?? null;
  const isHero = (o: JsonLdOffer) => !!pn && ((o.productId ?? '').includes(pn) || (o.url ?? '').includes(pn));
  const hero = offers.find(isHero) ?? null;
  return {
    url: opts.url, http_status: opts.status,
    page_state: blocked ? 'BLOCKED' : text.length < 400 ? 'EMPTY' : 'OK',
    blocked_marker: blocked?.[0] ?? null,
    title, text_chars: text.length,
    product_number_in_page: pn ? html.includes(pn) : null,
    oos_phrases_found: found.slice(0, 5),
    jsonld: { found: offers.length > 0, hero_offer: hero, offers_for_other_products: offers.filter((o) => !isHero(o)).length },
  };
}

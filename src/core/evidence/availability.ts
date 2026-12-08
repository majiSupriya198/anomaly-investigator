// Cross-attribute evidence: product availability from independent sources, and whether it explains the price change.
import type { PageEvidence } from './page.js';

export type Availability = 'OUT_OF_STOCK' | 'IN_STOCK' | 'NOT_FLAGGED' | 'UNKNOWN';
export type AvailabilitySource = 'crawler_same_crawl' | 'docs_json' | 'archive_jsonld' | 'archive_text' | 'vision_B';
export interface AvailabilitySignal { source: AvailabilitySource; value: Availability; raw: string | null; strength: 'strong' | 'weak' }
export interface AvailabilityAssessment {
  state: 'OUT_OF_STOCK' | 'IN_STOCK' | 'UNKNOWN' | 'CONFLICT';
  signals: AvailabilitySignal[];
  strong_oos_sources: number;
  /** The first crawl without a price is also the first crawl flagged out of stock (price lost exactly when availability changed). */
  price_lost_when_oos_started: boolean | null;
  summary: string;
}

const OOS_RE = /out\s*of\s*stock|sold\s*out|unavailable|not\s*available|niet\s*leverbaar|uitverkocht|ausverkauft|nicht\s*(verfügbar|lieferbar)|agotado|épuisé|indisponible|esaurito|OutOfStock|Discontinued|SoldOut/i;
const IN_RE = /^\s*(in\s*stock|available|InStock|LimitedAvailability|OnlineOnly|InStoreOnly|true)\s*$/i;

/** Normalise a crawler / schema.org availability value. A null or "None" outOfStock means "no OOS indicator found", not "in stock". */
export function normAvailability(raw: unknown): Availability {
  if (raw === undefined) return 'UNKNOWN';
  if (raw === null || raw === false) return 'NOT_FLAGGED';
  const s = String(raw).trim();
  if (!s || /^(none|null|false|undefined)$/i.test(s)) return 'NOT_FLAGGED';
  if (OOS_RE.test(s)) return 'OUT_OF_STOCK';
  if (IN_RE.test(s)) return 'IN_STOCK';
  return 'UNKNOWN';
}

export interface AvailabilityInput {
  crawlerSameCrawl?: unknown;            // sku_detail_v2 extract.outOfStock for the detection crawl (as-of)
  docsJson?: unknown;                    // docs_json extract.outOfStock; ignored when re-extracted later
  docsReextracted?: boolean | null;
  page?: PageEvidence | null;
  visionOosShown?: boolean | null; visionOosText?: string | null;
  history?: { ts: string; price_absent: boolean; oos: unknown }[]; // chronological, for the transition check
  firstFailureTs?: string | null;
}

export function assessAvailability(i: AvailabilityInput): AvailabilityAssessment {
  const signals: AvailabilitySignal[] = [];
  if (i.crawlerSameCrawl !== undefined) signals.push({ source: 'crawler_same_crawl', value: normAvailability(i.crawlerSameCrawl), raw: i.crawlerSameCrawl == null ? null : String(i.crawlerSameCrawl), strength: 'strong' });
  if (i.docsJson !== undefined && !i.docsReextracted) signals.push({ source: 'docs_json', value: normAvailability(i.docsJson), raw: i.docsJson == null ? null : String(i.docsJson), strength: 'strong' });
  const hero = i.page?.jsonld.hero_offer;
  if (hero?.availability) signals.push({ source: 'archive_jsonld', value: normAvailability(hero.availability), raw: hero.availability, strength: 'strong' });
  if (i.page?.page_state === 'OK' && i.page.oos_phrases_found.length)
    signals.push({ source: 'archive_text', value: 'OUT_OF_STOCK', raw: i.page.oos_phrases_found[0].snippet, strength: 'weak' }); // phrase may belong to a carousel item
  if (i.visionOosShown != null) signals.push({ source: 'vision_B', value: i.visionOosShown ? 'OUT_OF_STOCK' : 'NOT_FLAGGED', raw: i.visionOosText ?? null, strength: 'strong' });

  const strongOos = signals.filter((s) => s.strength === 'strong' && s.value === 'OUT_OF_STOCK').length;
  const strongIn = signals.filter((s) => s.strength === 'strong' && s.value === 'IN_STOCK').length;
  // A weak signal (page text) only corroborates; it never establishes availability on its own.
  const state: AvailabilityAssessment['state'] = strongOos && strongIn ? 'CONFLICT' : strongOos ? 'OUT_OF_STOCK' : strongIn ? 'IN_STOCK' : 'UNKNOWN';

  let transition: boolean | null = null;
  if (i.history?.length && i.firstFailureTs) {
    const idx = i.history.findIndex((h) => h.ts === i.firstFailureTs);
    const prev = idx > 0 ? i.history.slice(0, idx).reverse().find((h) => !h.price_absent) : undefined;
    if (idx >= 0 && prev) transition = normAvailability(i.history[idx].oos) === 'OUT_OF_STOCK' && normAvailability(prev.oos) !== 'OUT_OF_STOCK';
  }
  const parts = signals.map((s) => `${s.source}=${s.value}${s.raw ? ` ("${s.raw.slice(0, 60)}")` : ''}`);
  return { state, signals, strong_oos_sources: strongOos, price_lost_when_oos_started: transition, summary: `${state}${parts.length ? ` — ${parts.join('; ')}` : ' — no availability evidence'}` };
}

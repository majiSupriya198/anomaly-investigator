// Root Cause Analysis + Classification: deterministic decision (core/rules/decide.ts). No model call.
// Everything here is pinned to the ANOMALY-DATE crawl: the crawl the Hub flagged for this sample.
import { decide, type Decision, type ExtractedSource } from '../core/rules/decide.js';
import { retailerConfig } from '../core/config/retailers.js';
import { assessAvailability, type AvailabilityAssessment } from '../core/evidence/availability.js';
import type { PageEvidence } from '../core/evidence/page.js';
import { isAbsent, normalizePrice } from '../core/normalize/price.js';
import { docsValue, type SampleContext } from './investigation.js';
import type { HistoryFindings } from './history.js';
import type { ScreenshotFindings } from './screenshots.js';
import type { ProductIdFindings } from './productId.js';
import { runAgent } from './envelope.js';
import type { DomEvidence } from '../core/evidence/dom.js';
import { isNullIssue } from '../core/evidence/aiReason.js';
import type { ReasonFindings } from './reasonCheck.js';
import type { JsonLdEvidence } from '../core/evidence/jsonld.js';

/** The screenshot and the extracted value of the anomaly-date crawl, with where each came from. */
export interface AnomalyDateEvidence {
  date: string;                       // YYYY-MM-DD of the anomaly crawl
  ts: string;                         // crawl time (docs_json gather time, else the crawl date, else the occurrence)
  screenshot: { url: string | null; ts: string | null; source: 'hub_evidence' | 'history_row' | null; date_matches: boolean | null };
  extracted: { value: unknown; source: ExtractedSource; ts: string | null };
  notes: string[];
}

type Row = HistoryFindings['rows'][number];
/** Databricks column holding each attribute in the history rows (only these two are queried). */
const ROW_VALUE: Record<string, (r: Row) => unknown> = { 'extract.price': (r) => r.extract_price, 'extract.outOfStock': (r) => r.oos };

export function anomalyDateEvidence(ctx: SampleContext, h: HistoryFindings | null): AnomalyDateEvidence {
  const notes: string[] = [];
  const date = ctx.crawl?.date ?? ctx.anchor.slice(0, 10);
  const ts = ctx.anchor;
  // Real (not imputed) crawls on the anomaly date, nearest to the crawl time first.
  const sameDay = (h?.rows ?? []).filter((r) => r.ts.slice(0, 10) === date && !r.imputed)
    .sort((a, b) => Math.abs(Date.parse(a.ts) - Date.parse(ts)) - Math.abs(Date.parse(b.ts) - Date.parse(ts)));

  // Screenshot: the Hub evidence crawl's own screenshot; else the same-day Databricks crawl record's.
  let screenshot: AnomalyDateEvidence['screenshot'] = { url: null, ts: null, source: null, date_matches: null };
  if (ctx.crawl?.screenshotUrl) {
    // Independent check: the crawl's own docs_json gather time must fall on the same day as the screenshot's storage path.
    const gather = ctx.docs?.gatherTimestamp?.slice(0, 10) ?? null;
    screenshot = { url: ctx.crawl.screenshotUrl, ts, source: 'hub_evidence', date_matches: gather ? gather === ctx.crawl.date : true };
    if (gather && gather !== ctx.crawl.date) notes.push(`The evidence screenshot is stored under ${ctx.crawl.date} but its crawl ran on ${gather}.`);
  }
  else {
    const r = sameDay.find((x) => x.screenshot_url);
    if (r) { screenshot = { url: r.screenshot_url, ts: r.ts, source: 'history_row', date_matches: true }; notes.push('Screenshot taken from the Databricks crawl record of the anomaly date (the Hub evidence has no screenshot link).'); }
    else notes.push(`No screenshot for the anomaly-date crawl (${date}): the Hub evidence has no screenshot link and no crawl record of that day has one.`);
  }

  // Extracted value of the same crawl, strongest source first.
  let extracted: AnomalyDateEvidence['extracted'] = { value: undefined, source: 'unknown', ts: null };
  const col = ROW_VALUE[ctx.attribute];
  const docsSameCrawl = !!ctx.docs?.gatherTimestamp && ctx.docs.gatherTimestamp.slice(0, 10) === date && ctx.checks.docs_reextracted_after_crawl !== true;
  if (col && sameDay[0]) extracted = { value: col(sameDay[0]) ?? null, source: 'dbx_same_crawl', ts: sameDay[0].ts };
  else if (docsSameCrawl && (ctx.docs_extract || ctx.docs_feedback)) extracted = { value: docsValue({ extract: ctx.docs_extract ?? undefined, feedback: ctx.docs_feedback ?? undefined }, ctx.attribute), source: 'docs_same_crawl', ts: ctx.docs!.gatherTimestamp! };
  else if (ctx.anomaly.issue_type !== 'null-issues' && ctx.evidence.attribute_value !== undefined) extracted = { value: ctx.evidence.attribute_value, source: 'hub_evidence', ts };
  else if (ctx.anomaly.issue_type === 'null-issues') { extracted = { value: null, source: 'issue_type', ts }; notes.push('No crawl record for the anomaly date: the extracted value is taken as null because the Hub flagged this crawl\'s stored value as null.'); }
  else notes.push('No extracted value found for the anomaly-date crawl.');
  if (ctx.checks.docs_reextracted_after_crawl && extracted.source !== 'dbx_same_crawl') notes.push('docs_json was re-extracted later, so it is not used as the anomaly-date value.');
  return { date, ts, screenshot, extracted, notes };
}

/** Availability of the anomaly-date crawl from every source (supporting evidence for price decisions). */
export function availabilityFor(ctx: SampleContext, h: HistoryFindings | null, s: ScreenshotFindings | null, page: PageEvidence | null, ad: AnomalyDateEvidence): AvailabilityAssessment {
  const row = h?.rows.find((r) => r.ts === ad.extracted.ts) ?? h?.rows.find((r) => r.ts.slice(0, 10) === ad.date && !r.imputed);
  const sameCrawlDocs = !!ctx.docs?.gatherTimestamp && ctx.docs.gatherTimestamp.slice(0, 10) === ad.date;
  const S = s?.vision.verdict === 'CONCLUSIVE' ? s.vision.shots.find((x) => x.role === 'anomaly_date' && x.available) : undefined;
  const cur = retailerConfig(ctx.anomaly.retailer).currency;
  return assessAvailability({
    crawlerSameCrawl: row ? (row.oos ?? null) : undefined,
    docsJson: sameCrawlDocs && ctx.docs_extract ? (ctx.docs_extract.outOfStock ?? null) : undefined,
    docsReextracted: ctx.checks.docs_reextracted_after_crawl,
    page,
    visionOosShown: S ? S.out_of_stock_shown : null, visionOosText: S?.out_of_stock_text ?? null,
    history: h?.rows.filter((r) => !r.imputed).map((r) => ({ ts: r.ts, price_absent: isAbsent(normalizePrice(r.extract_price, cur)), oos: r.oos })),
    firstFailureTs: h?.stats?.first_failure_at_or_after?.ts ?? null,
  });
}

export function rootCauseAgent(ctx: SampleContext, h: HistoryFindings | null, s: ScreenshotFindings | null, p: ProductIdFindings | null, page: PageEvidence | null, ad: AnomalyDateEvidence, agent = 'root_cause', dom: DomEvidence | null = null, reason: ReasonFindings | null = null, jsonld: JsonLdEvidence | null = null) {
  const cfg = retailerConfig(ctx.anomaly.retailer);
  const availability = availabilityFor(ctx, h, s, page, ad);
  const input = {
    retailer: ctx.anomaly.retailer,
    attribute: ctx.attribute,
    anomaly: { id: ctx.anomaly.id, productNo: ctx.productNo, ts: ad.ts },
    extractedAtDetection: ad.extracted.value,
    extractedSource: ad.extracted.source,
    extractedTs: ad.extracted.ts,
    screenshot: { url: ad.screenshot.url, ts: ad.screenshot.ts, dateMatches: ad.screenshot.date_matches },
    extractedLatest: h?.screenshots.C?.value,
    productIdentity: p?.combined ?? 'UNCERTAIN',
    identityVisionConfirmed: p?.vision_confirmed ?? false,
    identityBasis: p?.basis ?? [],
    history: h?.stats ?? null,
    vision: s?.vision ?? null,
    availability,
    page,
    detector: { presence: (ctx.evidence.presence as string) ?? null, detected_via: (ctx.evidence.detected_via as string) ?? null },
    currency: cfg.currency,
    decimal: cfg.decimal,
    dom,
    nullCase: isNullIssue(ctx.anomaly.issue_type) && reason ? { reason: reason.reason, check: reason.check, claimedInSource: reason.claimed_in_source, structuredValue: reason.structured_value, listMarkup: reason.list_markup ?? null, blankTail: s?.blank_tail ?? null } : null,
    jsonld,
    screenshotCoverage: s?.coverage ?? null,
    // The hero price of the same crawl, to recognise a unit price misread as the main price.
    heroPrice: ctx.docs_extract && ctx.docs?.gatherTimestamp?.slice(0, 10) === ad.date ? (ctx.docs_extract.price ?? null) : undefined,
  } as const;
  return runAgent<typeof input, Decision>(agent, input, async ({ notes }) => {
    notes.push(...ad.notes);
    return { status: 'OK', data: decide({ ...input, identityBasis: [...input.identityBasis] }) };
  });
}

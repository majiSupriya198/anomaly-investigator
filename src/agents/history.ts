// Historical Data Agent: six months of as-of extraction history (Databricks) cross-checked against GCS docs_json,
// first detection, last success, baseline stability, and selection of screenshots A (last success), B (first anomaly), C (latest).
import { analyzeHistory, toPoints, type HistoryStats } from '../core/history.js';
import { normalizePrice } from '../core/normalize/price.js';
import { minusDays } from '../core/sql/history.js';
import { gcsTimeline, type GcsDay } from '../integrations/gcsHistory.js';
import type { HistoryRowSource } from './historySource.js';
import type { SampleContext } from './investigation.js';
import { runAgent } from './envelope.js';

export interface ShotRef { url: string | null; ts: string | null; value: unknown }
export interface HistoryFindings {
  window: { start: string; end: string };
  as_of: string;
  mode: 'null' | 'non-null';
  stats: HistoryStats | null;
  rows: { ts: string; extract_price: string | null; amount: number | null; parsed_price: number | null; oos: string | null; imputed: boolean | null; versions: number; latest_version: unknown; screenshot_url: string | null }[];
  reextraction_changed: { ts: string; as_of: { price: unknown; oos: unknown }; latest: unknown }[];
  gcs: { days_checked: number; days_with_crawl: number; reextracted_days: number };
  dbx_vs_gcs_disagreements: { date: string; dbx: unknown; gcs: unknown }[];
  screenshots: { A: ShotRef | null; B: ShotRef; C: ShotRef | null };
  query: { sql: string; params: Record<string, string>; cached: boolean; ms: number };
}

export const HISTORY_DAYS = 183;

export function historyAgent(src: HistoryRowSource, ctx: SampleContext, today: string, opts: { gcs?: boolean } = {}) {
  return runAgent('historical_data', { sampleKey: ctx.sampleKey, productNo: ctx.docs?.productNo, anchor: ctx.anchor }, async ({ notes }) => {
    const productNo = ctx.docs?.productNo;
    if (!productNo) throw new Error('productNo unknown (docs_json missing); cannot query history');
    const window = { start: minusDays(ctx.anchor, HISTORY_DAYS), end: today };
    const q = await src.rows(ctx.anomaly.retailer, productNo, window.start, window.end);
    // Same productNo can appear on other URLs (variants/marketplace listings); keep the crawled URL only.
    const rows = q.rows.filter((r) => !r.url || !ctx.docs?.productUrl || r.url === ctx.docs.productUrl);
    if (q.rows.length !== rows.length) notes.push(`${q.rows.length - rows.length} rows for other URLs of this productNo were excluded.`);
    const points = toPoints(rows, ctx.occurrence_at);
    const mode = ctx.anomaly.issue_type === 'null-issues' ? 'null' : 'non-null';
    const stats = points.length ? analyzeHistory(points, ctx.anchor, mode, normalizePrice(ctx.evidence.attribute_value, 'EUR')) : null;
    if (!stats) notes.push('No rows in sku_detail_v2 for this product in the window.');

    let gcs: GcsDay[] = [];
    if (opts.gcs !== false && ctx.crawl) gcs = await gcsTimeline({ retailer: ctx.crawl.retailer, pageType: ctx.crawl.pageType, objectId: ctx.crawl.id, from: window.start, to: today });
    const gcsByDate = new Map(gcs.filter((d) => d.docsStatus === 200).map((d) => [d.date, d]));
    const disagreements = points.filter((p) => { const g = gcsByDate.get(p.ts.slice(0, 10)); return g && !g.reextracted && String(g.extractPrice ?? null) !== String(p.extract_price ?? null); })
      .map((p) => ({ date: p.ts.slice(0, 10), dbx: p.extract_price, gcs: gcsByDate.get(p.ts.slice(0, 10))!.extractPrice }));
    if (disagreements.length) notes.push(`${disagreements.length} days where Databricks and GCS docs_json disagree (not re-extracted).`);

    // Upstream parsed.price is a separate parser; flag when it disagrees with extract.price (e.g. "1.125€" parsed as 1.13).
    const parsedOff = points.filter((p) => p.real_crawl && p.price.kind === 'value' && p.parsed_price != null && Math.abs(p.parsed_price - p.price.amount!) > 0.01);
    if (parsedOff.length) notes.push(`Upstream parsed.price disagrees with extract.price on ${parsedOff.length} crawls (e.g. "${parsedOff[0].extract_price}" → ${parsedOff[0].parsed_price}); amounts here use our own normaliser.`);

    const shotFor = (ts?: string | null, url?: string | null) => url ?? (ts ? gcsByDate.get(ts.slice(0, 10))?.screenshotUrl ?? null : null);
    const evShot = (ctx.evidence.url ?? ctx.evidence.gather_screenshot_url ?? null) as string | null;
    const A = stats?.last_success_before_anchor ? { url: shotFor(stats.last_success_before_anchor.ts, stats.last_success_before_anchor.screenshot_url), ts: stats.last_success_before_anchor.ts, value: stats.last_success_before_anchor.value } : null;
    const B = stats?.first_failure_at_or_after
      ? { url: shotFor(stats.first_failure_at_or_after.ts, stats.first_failure_at_or_after.screenshot_url), ts: stats.first_failure_at_or_after.ts, value: stats.first_failure_at_or_after.raw }
      : { url: evShot, ts: ctx.anchor, value: ctx.evidence.attribute_value ?? null };
    if (!stats?.first_failure_at_or_after) notes.push('First failure not found in history; screenshot B = the Hub evidence screenshot.');
    const C = stats?.latest ? { url: shotFor(stats.latest.ts, stats.latest.screenshot_url), ts: stats.latest.ts, value: stats.latest.raw } : null;
    if (!A) notes.push('No successful crawl before the first failure in the window.');

    const data: HistoryFindings = {
      window, as_of: ctx.occurrence_at, mode, stats,
      rows: points.map((p) => ({ ts: p.ts, extract_price: p.extract_price, amount: p.price.amount ?? null, parsed_price: p.parsed_price, oos: p.out_of_stock ? String(p.out_of_stock).slice(0, 60) : null, imputed: p.is_imputed, versions: p.versions, latest_version: p.latest_version, screenshot_url: p.screenshot_url })),
      reextraction_changed: points.filter((p) => p.latest_version && (String(p.latest_version.extract_price) !== String(p.extract_price) || String(p.latest_version.out_of_stock ?? null) !== String(p.out_of_stock ?? null)))
        .map((p) => ({ ts: p.ts, as_of: { price: p.extract_price, oos: p.out_of_stock }, latest: p.latest_version })).slice(-10),
      gcs: { days_checked: gcs.length, days_with_crawl: gcsByDate.size, reextracted_days: gcs.filter((d) => d.reextracted).length },
      dbx_vs_gcs_disagreements: disagreements.slice(0, 20),
      screenshots: { A, B, C },
      query: { sql: q.sql, params: q.params, cached: q.cached, ms: q.ms },
    };
    return { status: stats ? (stats.notes.length ? 'PARTIAL' : 'OK') : 'PARTIAL', data };
  });
}

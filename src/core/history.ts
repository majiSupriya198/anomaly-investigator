// Historical extraction analysis. Pure functions over rows returned by the history query.
import { isAbsent, normalizePrice, pricesEqual, type NormalizedPrice } from './normalize/price.js';

export interface HistoryRow {
  id: string;
  ts: string;               // crawl timestamp (ISO)
  extract_price: string | null;
  parsed_price: number | null;
  out_of_stock: string | null;
  is_imputed: boolean | null;
  duplicate: boolean | null;
  url: string | null;
  screenshot_url: string | null;
  product_no: string | null;
  store_no: string | null;
  variant: string | null;
  inserted_at?: string | null; // _insertTimestamp — version of this crawl's extraction
  attr_value?: string | null;  // the anomaly attribute's value for this crawl, when the query selected one
}

export interface HistoryPoint extends HistoryRow {
  price: NormalizedPrice;
  real_crawl: boolean;
  versions: number;                       // how many extraction versions exist for this crawl
  latest_version: { inserted_at: string | null; extract_price: string | null; out_of_stock: string | null } | null;
}

/**
 * Collapse extraction versions to one point per crawl, using as-of semantics:
 * the value is the latest version inserted at or before `asOf` (what the anomaly detector saw),
 * falling back to the earliest version if all were inserted later. The newest version is kept for comparison.
 */
export function collapseVersions(rows: HistoryRow[], asOf?: string): HistoryRow[] & { _meta?: never } {
  const groups = new Map<string, HistoryRow[]>();
  for (const r of rows) {
    const k = `${r.id}|${r.ts}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out: (HistoryRow & { _versions: number; _latest: HistoryRow })[] = [];
  for (const g of groups.values()) {
    g.sort((a, b) => String(a.inserted_at ?? '').localeCompare(String(b.inserted_at ?? '')));
    const eligible = asOf ? g.filter((r) => !r.inserted_at || r.inserted_at <= asOf) : g;
    const chosen = eligible.at(-1) ?? g[0];
    out.push({ ...chosen, _versions: g.length, _latest: g.at(-1)! });
  }
  return out as any;
}

export interface HistoryStats {
  rows: number;
  real_crawls: number;        // excludes imputed rows (imputed = copied forward, not observed)
  imputed_rows: number;
  with_value: number;
  null_or_empty: number;
  zero: number;
  success_pct: number | null; // with_value / real_crawls
  distinct_values: number[];
  last_success_before_anchor: { ts: string; value: number | null; screenshot_url: string | null } | null;
  first_failure_at_or_after: { ts: string; raw: unknown; screenshot_url: string | null } | null;
  latest: { ts: string; raw: unknown; screenshot_url: string | null } | null;
  stable_baseline_value: number | null; // modal value over last 7 successful real crawls before anchor
  baseline_reliability: 'RELIABLE' | 'INTERMITTENT' | 'UNRELIABLE' | 'NO_DATA'; // presence of a value only
  baseline_stability: 'STABLE' | 'SHIFTED' | 'NO_DATA';  // did the value itself stay the same before the first failure?
  long_run_value: number | null;                          // modal value over all successes before the first failure
  last_value_change_before_failure: { ts: string; from: number; to: number } | null;
  missing_days: number;       // calendar days in window with no real crawl
  notes: string[];
}

export function toPoints(rows: HistoryRow[], asOf?: string, currency: string | null = null, decimal: ',' | '.' | null = null): HistoryPoint[] {
  return (collapseVersions(rows, asOf) as (HistoryRow & { _versions: number; _latest: HistoryRow })[])
    .map(({ _versions, _latest, ...r }) => ({
      ...r,
      price: normalizePrice(r.extract_price ?? null, currency, decimal),
      real_crawl: !r.is_imputed,
      versions: _versions,
      latest_version: _versions > 1 ? { inserted_at: _latest.inserted_at ?? null, extract_price: _latest.extract_price, out_of_stock: _latest.out_of_stock } : null,
    }))
    .sort((a, b) => a.ts.localeCompare(b.ts));
}

/**
 * anchor = the occurrence/crawl time at which the anomaly was observed for this product.
 * Baseline is computed strictly from real crawls BEFORE the first failure (never from future values).
 * isFailure decides what counts as an anomalous observation (null-issue: absent value; non-null: value differs from baseline).
 */
export function analyzeHistory(points: HistoryPoint[], anchorIso: string, mode: 'null' | 'non-null', anomalousValue?: NormalizedPrice): HistoryStats {
  const notes: string[] = [];
  const real = points.filter((p) => p.real_crawl);
  const withVal = real.filter((p) => p.price.kind === 'value');
  const nullish = real.filter((p) => isAbsent(p.price));
  const zero = real.filter((p) => p.price.kind === 'zero');

  const isFailure = (p: HistoryPoint) =>
    mode === 'null' ? isAbsent(p.price) : !!anomalousValue && pricesEqual(p.price, anomalousValue) === true;

  // first failure: walk back from anchor while failures continue → start of the current anomalous streak
  const upToAnchor = real.filter((p) => p.ts <= anchorIso);
  let firstFail: HistoryPoint | null = null;
  for (let i = upToAnchor.length - 1; i >= 0; i--) {
    if (isFailure(upToAnchor[i])) firstFail = upToAnchor[i]; else break;
  }
  if (!firstFail) notes.push('Anchor crawl not found as a failure in history (crawl may be missing from the table, or value differs).');
  const cutoff = firstFail?.ts ?? anchorIso;
  const before = real.filter((p) => p.ts < cutoff && !isFailure(p) && p.price.kind === 'value');
  const lastOk = before.at(-1) ?? null;

  const recent = before.slice(-7).map((p) => p.price.amount!);
  const counts = new Map<number, number>();
  recent.forEach((v) => counts.set(v, (counts.get(v) ?? 0) + 1));
  const modal = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  // Value stability: a short recent baseline can itself be wrong (e.g. loyalty points extracted for two weeks).
  const longCounts = new Map<number, number>();
  before.forEach((p) => longCounts.set(p.price.amount!, (longCounts.get(p.price.amount!) ?? 0) + 1));
  const longRun = [...longCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  let lastChange: HistoryStats['last_value_change_before_failure'] = null;
  for (let i = before.length - 1; i > 0; i--) {
    if (pricesEqual(before[i].price, before[i - 1].price) === false) { lastChange = { ts: before[i].ts, from: before[i - 1].price.amount!, to: before[i].price.amount! }; break; }
  }
  const stability: HistoryStats['baseline_stability'] = !before.length ? 'NO_DATA' : modal !== null && longRun !== null && modal !== longRun ? 'SHIFTED' : 'STABLE';
  if (stability === 'SHIFTED')
    notes.push(`Baseline shifted: recent value ${modal} differs from the long-run value ${longRun}` +
      (lastChange ? ` (changed ${lastChange.from} → ${lastChange.to} on ${lastChange.ts.slice(0, 10)}).` : '.') +
      ' The recent baseline and screenshot A may not be a true previous success.');

  const pre = real.filter((p) => p.ts < cutoff);
  const preSuccess = pre.length ? pre.filter((p) => p.price.kind === 'value').length / pre.length : null;
  let reliability: HistoryStats['baseline_reliability'] = 'NO_DATA';
  if (pre.length >= 3 && preSuccess !== null) reliability = preSuccess >= 0.9 ? 'RELIABLE' : preSuccess >= 0.5 ? 'INTERMITTENT' : 'UNRELIABLE';
  else if (pre.length > 0) { reliability = 'UNRELIABLE'; notes.push(`Only ${pre.length} real crawls before first failure.`); }

  const days = new Set(real.map((p) => p.ts.slice(0, 10)));
  let missing = 0;
  if (points.length) {
    const start = new Date(points[0].ts.slice(0, 10)), end = new Date(points.at(-1)!.ts.slice(0, 10));
    for (let d = start; d <= end; d = new Date(d.getTime() + 86400000)) if (!days.has(d.toISOString().slice(0, 10))) missing++;
  }
  const latest = real.at(-1) ?? null;
  return {
    rows: points.length, real_crawls: real.length, imputed_rows: points.length - real.length,
    with_value: withVal.length, null_or_empty: nullish.length, zero: zero.length,
    success_pct: real.length ? Math.round((withVal.length / real.length) * 1000) / 10 : null,
    distinct_values: [...new Set(withVal.map((p) => p.price.amount!))].sort((a, b) => a - b),
    last_success_before_anchor: lastOk ? { ts: lastOk.ts, value: lastOk.price.amount, screenshot_url: lastOk.screenshot_url } : null,
    first_failure_at_or_after: firstFail ? { ts: firstFail.ts, raw: firstFail.extract_price, screenshot_url: firstFail.screenshot_url } : null,
    latest: latest ? { ts: latest.ts, raw: latest.extract_price, screenshot_url: latest.screenshot_url } : null,
    stable_baseline_value: modal,
    baseline_reliability: reliability,
    baseline_stability: stability,
    long_run_value: longRun,
    last_value_change_before_failure: lastChange,
    missing_days: missing,
    notes,
  };
}

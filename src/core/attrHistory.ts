// Six-month history of the anomaly's own attribute (description, GTIN, unit price, …). Pure functions over history rows.
// Price keeps its dedicated analysis (core/history.ts); this covers every other attribute kind with the same normaliser
// the screenshot comparison uses, so "the value changed" means the same thing in both places.
import { collapseVersions, type HistoryRow } from './history.js';
import { compareValues, normalizeValue, type AttrKind, type NormValue } from './compare/values.js';

export type AttrHistoryView = 'numeric' | 'categorical';

/** Kinds shown as a line over time; everything else is a value timeline (which value, when it changed). */
const NUMERIC_KINDS = new Set<AttrKind>(['rating', 'count', 'unit_price', 'quantity']);
export const historyViewFor = (kind: AttrKind): AttrHistoryView => (NUMERIC_KINDS.has(kind) ? 'numeric' : 'categorical');

export interface AttrPoint {
  ts: string;
  raw: string | null;
  norm: NormValue;
  /** Identity of the value for change detection (null = absent). */
  key: string | null;
  numeric: number | null;
  real_crawl: boolean;
  versions: number;
  screenshot_url: string | null;
}

export interface AttrHistoryStats {
  kind: AttrKind;
  view: AttrHistoryView;
  /** Unit of `numeric` values (quantity is in base units). */
  unit: string | null;
  rows: number;
  real_crawls: number;
  imputed_rows: number;
  with_value: number;
  absent: number;
  unparseable: number;
  success_pct: number | null;       // with a usable value / real crawls
  distinct_values: number;
  top_values: { display: string; count: number; first_ts: string; last_ts: string }[];
  value_changes: number;            // real crawls where the value differs from the previous real crawl
  changes: { ts: string; from: string; to: string }[];
  baseline_display: string | null;  // modal value over the last 7 crawls with a value before the first anomaly
  baseline_numeric: number | null;
  baseline_reliability: 'RELIABLE' | 'INTERMITTENT' | 'UNRELIABLE' | 'NO_DATA';
  baseline_stability: 'STABLE' | 'SHIFTED' | 'NO_DATA';
  long_run_display: string | null;
  last_success_before_anchor: { ts: string; value: string; screenshot_url: string | null } | null;
  first_failure_at_or_after: { ts: string; raw: string | null; screenshot_url: string | null } | null;
  latest: { ts: string; raw: string | null; screenshot_url: string | null } | null;
  missing_days: number;
  notes: string[];
}

function keyOf(n: NormValue): string | null {
  if (n.state === 'ABSENT') return null;
  const v = Array.isArray(n.value) ? [...n.value].sort() : n.value;
  return `${n.state}:${JSON.stringify(v)}`;
}

function numericOf(kind: AttrKind, n: NormValue): number | null {
  if (n.state !== 'VALUE') return null;
  if (kind === 'quantity') return n.measures?.[0]?.base ?? null;
  return typeof n.value === 'number' ? n.value : null;
}

const UNIT: Partial<Record<AttrKind, string>> = { rating: 'stars', count: 'reviews' };
const DIM_UNIT = { mass: 'g', volume: 'ml', length: 'cm', count: 'ct' } as const;
function unitOf(kind: AttrKind, points: AttrPoint[]): string | null {
  if (kind !== 'quantity') return UNIT[kind] ?? null;
  const dim = points.find((p) => p.norm.measures?.length)?.norm.measures![0]!.dim;
  return dim ? DIM_UNIT[dim] : null;
}

/** `rawOf` picks the attribute's value from a row (attr_value, or out_of_stock for availability). */
export function toAttrPoints(rows: HistoryRow[], kind: AttrKind, rawOf: (r: HistoryRow) => unknown, asOf?: string, opts: { currency?: string | null; decimal?: ',' | '.' | null; retailer?: string | null } = {}): AttrPoint[] {
  return (collapseVersions(rows, asOf) as (HistoryRow & { _versions: number; _latest: HistoryRow })[])
    .map((r) => {
      const raw = rawOf(r);
      const norm = normalizeValue(kind, raw ?? null, { ...opts, side: 'extracted' });
      return { ts: r.ts, raw: raw == null ? null : String(raw), norm, key: keyOf(norm), numeric: numericOf(kind, norm), real_crawl: !r.is_imputed, versions: r._versions, screenshot_url: r.screenshot_url };
    })
    .sort((a, b) => a.ts.localeCompare(b.ts));
}

const modal = <T>(xs: T[]) => {
  const c = new Map<T, number>();
  xs.forEach((x) => c.set(x, (c.get(x) ?? 0) + 1));
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

/**
 * Same semantics as the price analysis: the baseline is built only from real crawls before the first anomalous one.
 * null-issues: an absent value is anomalous. non-null: the value equal to the anomalous one is (normalised comparison).
 */
export function analyzeAttrHistory(points: AttrPoint[], anchorIso: string, kind: AttrKind, mode: 'null' | 'non-null', anomalous?: NormValue): AttrHistoryStats {
  const notes: string[] = [];
  const real = points.filter((p) => p.real_crawl);
  const isFailure = (p: AttrPoint) => {
    if (mode === 'null') return p.norm.state === 'ABSENT';
    if (!anomalous || anomalous.state === 'ABSENT') return false;
    if (p.key !== null && p.key === keyOf(anomalous)) return true;
    return compareValues(kind, p.norm, anomalous) === 'MATCH';
  };

  const upToAnchor = real.filter((p) => p.ts <= anchorIso);
  let firstFail: AttrPoint | null = null;
  for (let i = upToAnchor.length - 1; i >= 0; i--) { if (isFailure(upToAnchor[i]!)) firstFail = upToAnchor[i]!; else break; }
  if (!firstFail) notes.push('The anomalous value was not found at the anomaly date in history (crawl missing from the table, or the stored value differs).');
  const cutoff = firstFail?.ts ?? anchorIso;
  const before = real.filter((p) => p.ts < cutoff && !isFailure(p) && p.norm.state === 'VALUE');
  const lastOk = before.at(-1) ?? null;

  const recentKey = modal(before.slice(-7).map((p) => p.key!));
  const longKey = modal(before.map((p) => p.key!));
  const byKey = (k: string | null) => (k === null ? null : before.find((p) => p.key === k) ?? null);
  const stability: AttrHistoryStats['baseline_stability'] = !before.length ? 'NO_DATA' : recentKey !== longKey ? 'SHIFTED' : 'STABLE';
  if (stability === 'SHIFTED') notes.push(`Baseline shifted: the recent value "${byKey(recentKey)?.norm.display}" differs from the long-run value "${byKey(longKey)?.norm.display}".`);

  const pre = real.filter((p) => p.ts < cutoff);
  const preOk = pre.length ? pre.filter((p) => p.norm.state === 'VALUE').length / pre.length : null;
  let reliability: AttrHistoryStats['baseline_reliability'] = 'NO_DATA';
  if (pre.length >= 3 && preOk !== null) reliability = preOk >= 0.9 ? 'RELIABLE' : preOk >= 0.5 ? 'INTERMITTENT' : 'UNRELIABLE';
  else if (pre.length > 0) { reliability = 'UNRELIABLE'; notes.push(`Only ${pre.length} real crawls before the first anomaly.`); }

  const changes: AttrHistoryStats['changes'] = [];
  for (let i = 1; i < real.length; i++) if (real[i]!.key !== real[i - 1]!.key) changes.push({ ts: real[i]!.ts, from: real[i - 1]!.norm.display, to: real[i]!.norm.display });

  const groups = new Map<string, { display: string; count: number; first_ts: string; last_ts: string }>();
  for (const p of real) {
    if (p.key === null) continue;
    const g = groups.get(p.key);
    if (g) { g.count++; g.last_ts = p.ts; } else groups.set(p.key, { display: p.norm.display, count: 1, first_ts: p.ts, last_ts: p.ts });
  }

  const days = new Set(real.map((p) => p.ts.slice(0, 10)));
  let missing = 0;
  if (points.length) {
    const start = new Date(points[0]!.ts.slice(0, 10)), end = new Date(points.at(-1)!.ts.slice(0, 10));
    for (let d = start; d <= end; d = new Date(d.getTime() + 86400000)) if (!days.has(d.toISOString().slice(0, 10))) missing++;
  }
  const withValue = real.filter((p) => p.norm.state === 'VALUE').length;
  const unparseable = real.filter((p) => p.norm.state === 'UNPARSEABLE').length;
  if (unparseable) notes.push(`${unparseable} crawls stored a value the normaliser can't use (e.g. "${real.find((p) => p.norm.state === 'UNPARSEABLE')!.raw?.slice(0, 60)}").`);
  const latest = real.at(-1) ?? null;
  const base = byKey(recentKey);
  return {
    kind, view: historyViewFor(kind), unit: unitOf(kind, points),
    rows: points.length, real_crawls: real.length, imputed_rows: points.length - real.length,
    with_value: withValue, absent: real.filter((p) => p.norm.state === 'ABSENT').length, unparseable,
    success_pct: real.length ? Math.round((withValue / real.length) * 1000) / 10 : null,
    distinct_values: groups.size,
    top_values: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 8),
    value_changes: changes.length,
    changes: changes.slice(-15),
    baseline_display: base?.norm.display ?? null,
    baseline_numeric: base?.numeric ?? null,
    baseline_reliability: reliability,
    baseline_stability: stability,
    long_run_display: byKey(longKey)?.norm.display ?? null,
    last_success_before_anchor: lastOk ? { ts: lastOk.ts, value: lastOk.raw ?? lastOk.norm.display, screenshot_url: lastOk.screenshot_url } : null, // raw: what the crawler stored
    first_failure_at_or_after: firstFail ? { ts: firstFail.ts, raw: firstFail.raw, screenshot_url: firstFail.screenshot_url } : null,
    latest: latest ? { ts: latest.ts, raw: latest.raw, screenshot_url: latest.screenshot_url } : null,
    missing_days: missing,
    notes,
  };
}

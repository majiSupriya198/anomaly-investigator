// Parse an uploaded anomaly file into sample targets. Lenient on purpose: accepts CSV/TSV/semicolon files with or
// without headers, JSON (array or {items}), or plain text, and finds anomaly IDs in id columns or Anomaly Hub links.
export interface TargetMeta { retailer?: string; attribute?: string; page_type?: string; issue_type?: string; review_status?: string }
export interface UploadTarget { anomalyId: string; occurrenceId?: string; evidenceIndex?: number; line: number; meta?: TargetMeta }
export interface ParsedUpload { format: 'csv' | 'json' | 'text'; rows: number; targets: UploadTarget[]; warnings: string[] }

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ANOMALY_KEYS = ['anomaly_id', 'anomalyid', 'anomaly', 'anomaly_uuid', 'id', 'url', 'link', 'hub_url', 'anomaly_url'];
const OCC_KEYS = ['occurrence_id', 'occurrenceid', 'occurrence'];
const IDX_KEYS = ['evidence_index', 'evidenceindex', 'sample', 'sample_index', 'sampleindex', 'index'];
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const norm = (k: string) => k.trim().toLowerCase().replace(/[\s-]+/g, '_');

/** Prefer an explicit ?anomaly=<uuid> in a Hub link, else the first UUID in the text. */
export function anomalyIdFrom(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v);
  const q = /[?&]anomaly=([0-9a-f-]{36})/i.exec(s);
  if (q) return q[1].toLowerCase();
  const m = s.match(UUID_RE);
  return m ? m[0].toLowerCase() : null;
}

function splitCsvLine(line: string, d: string): string[] {
  const out: string[] = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true; else if (c === d) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

function fromRecord(rec: Record<string, unknown>, line: number, warnings: string[]): UploadTarget | null {
  const keys = Object.fromEntries(Object.entries(rec).map(([k, v]) => [norm(k), v]));
  let anomalyId: string | null = null;
  for (const k of ANOMALY_KEYS) if (keys[k] != null && (anomalyId = anomalyIdFrom(keys[k]))) break;
  if (!anomalyId) anomalyId = anomalyIdFrom(Object.values(rec).join(' '));
  if (!anomalyId) return null;
  const t: UploadTarget = { anomalyId, line };
  // Anomaly Hub exports carry these columns; used to filter before any Hub call.
  const meta: TargetMeta = {};
  for (const k of ['retailer', 'attribute', 'page_type', 'issue_type', 'review_status'] as const) if (typeof keys[k] === 'string') meta[k] = (keys[k] as string).trim().replace(/`/g, '');
  if (Object.keys(meta).length) t.meta = meta;
  for (const k of OCC_KEYS) if (keys[k]) { const o = anomalyIdFrom(keys[k]); if (o && o !== anomalyId) { t.occurrenceId = o; break; } }
  for (const k of IDX_KEYS) if (keys[k] !== undefined && keys[k] !== '' && keys[k] !== null) {
    const n = Number(keys[k]);
    if (Number.isInteger(n) && n >= 0) t.evidenceIndex = n; else warnings.push(`line ${line}: ignored ${k}="${keys[k]}" (not a sample number)`);
    break;
  }
  if (t.evidenceIndex !== undefined && !t.occurrenceId) { warnings.push(`line ${line}: sample number given without occurrence_id; using all samples of the latest occurrence`); delete t.evidenceIndex; }
  return t;
}

export function parseAnomalyFile(filename: string, content: string): ParsedUpload {
  const warnings: string[] = [];
  const text = content.replace(/^﻿/, '');
  if (/\.(xlsx|xls|numbers)$/i.test(filename)) throw new Error('Excel files are not supported yet: save the sheet as CSV and upload that.');
  let targets: UploadTarget[] = [], rows = 0, format: ParsedUpload['format'] = 'text';

  const trimmed = text.trim();
  if (/\.json$/i.test(filename) || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let data: unknown;
    try { data = JSON.parse(trimmed); } catch { throw new Error('File looks like JSON but could not be parsed.'); }
    format = 'json';
    const arr = Array.isArray(data) ? data : Array.isArray((data as any)?.items) ? (data as any).items : Array.isArray((data as any)?.anomalies) ? (data as any).anomalies : [data];
    arr.forEach((item: unknown, i: number) => {
      rows++;
      const t = typeof item === 'string' ? (anomalyIdFrom(item) ? { anomalyId: anomalyIdFrom(item)!, line: i + 1 } : null) : item && typeof item === 'object' ? fromRecord(item as Record<string, unknown>, i + 1, warnings) : null;
      if (t) targets.push(t); else warnings.push(`item ${i + 1}: no anomaly id found`);
    });
  } else {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const first = lines[0] ?? '';
    const d = ['\t', ';', ','].map((c) => [c, first.split(c).length] as const).sort((a, b) => b[1] - a[1])[0];
    const delim = d && d[1] > 1 ? d[0] : null;
    if (delim) {
      format = 'csv';
      const head = splitCsvLine(first, delim).map(norm);
      const hasHeader = !anomalyIdFrom(first) || head.some((h) => [...ANOMALY_KEYS, ...OCC_KEYS, ...IDX_KEYS].includes(h));
      const body = hasHeader ? lines.slice(1) : lines;
      body.forEach((l, i) => {
        rows++;
        const cells = splitCsvLine(l, delim);
        const rec = hasHeader ? Object.fromEntries(head.map((h, j) => [h, cells[j] ?? ''])) : Object.fromEntries(cells.map((c, j) => [`col${j}`, c]));
        const t = fromRecord(rec, i + (hasHeader ? 2 : 1), warnings);
        if (t) targets.push(t); else warnings.push(`line ${i + (hasHeader ? 2 : 1)}: no anomaly id found`);
      });
    } else {
      lines.forEach((l, i) => { rows++; const id = anomalyIdFrom(l); if (id) targets.push({ anomalyId: id, line: i + 1 }); else if (i > 0 || !/[a-z]/i.test(l) || l.length > 40) warnings.push(`line ${i + 1}: no anomaly id found`); });
    }
  }
  // de-duplicate identical targets
  const seen = new Set<string>();
  const before = targets.length;
  targets = targets.filter((t) => { const k = `${t.anomalyId}|${t.occurrenceId ?? ''}|${t.evidenceIndex ?? ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
  if (before > targets.length) warnings.push(`${before - targets.length} duplicate rows ignored`);
  if (!targets.length) throw new Error('No anomaly IDs found. Include an anomaly_id column, Anomaly Hub links, or one ID per line.');
  return { format, rows, targets, warnings: warnings.slice(0, 50) };
}

export interface UploadFilters { attribute?: string; page_type?: string; review?: 'any' | 'reviewed' | 'unreviewed'; retailer?: string }
export const DEFAULT_FILTERS: Required<UploadFilters> = { attribute: 'extract.price', page_type: 'detail', review: 'any', retailer: '' };

/** Apply filters using the file's own columns. Rows without that column pass (the Hub check decides later). */
export function filterTargets(targets: UploadTarget[], f: UploadFilters) {
  const ff = { ...DEFAULT_FILTERS, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined && v !== null)) } as Required<UploadFilters>;
  const isReviewed = (s?: string) => !!s && s.trim() !== '';
  return targets.filter((t) => {
    const m = t.meta ?? {};
    if (ff.attribute !== 'all' && m.attribute !== undefined && m.attribute !== ff.attribute) return false;
    if (ff.page_type !== 'all' && m.page_type !== undefined && m.page_type !== ff.page_type) return false;
    if (ff.review === 'reviewed' && m.review_status !== undefined && !isReviewed(m.review_status)) return false;
    if (ff.review === 'unreviewed' && m.review_status !== undefined && isReviewed(m.review_status)) return false;
    if (ff.retailer && m.retailer !== undefined && !m.retailer.toLowerCase().includes(ff.retailer.toLowerCase())) return false;
    return true;
  });
}

/** Breakdown of the whole file (no Hub calls), for the preview. */
export function summarizeTargets(targets: UploadTarget[]) {
  const count = (k: keyof TargetMeta) => {
    const m = new Map<string, number>();
    targets.forEach((t) => { const v = t.meta?.[k]; if (v !== undefined) m.set(v || '(none)', (m.get(v || '(none)') ?? 0) + 1); });
    return [...m].sort((a, b) => b[1] - a[1]).map(([value, n]) => ({ value, n }));
  };
  return { anomalies: new Set(targets.map((t) => t.anomalyId)).size, has_metadata: targets.some((t) => t.meta), attribute: count('attribute'), page_type: count('page_type'), review_status: count('review_status'), retailers: new Set(targets.map((t) => t.meta?.retailer).filter(Boolean)).size };
}

// Historical extraction rows from Databricks, with batching and caching.
// One scan per retailer covers many productNos (prefetch); per-sample lookups are then served from cache.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { HistoryRow } from '../core/history.js';
import { buildHistoryQuery, historyAttrColumn, isMissingColumnError } from '../core/sql/history.js';
import type { SqlSource } from '../integrations/databricks.js';

export interface HistoryRowsResult {
  rows: HistoryRow[]; sql: string; params: Record<string, string>; cached: boolean; ms: number;
  /** Column queried for the anomaly attribute (rows carry it as attr_value); null when the base columns cover it. */
  attr_column: string | null;
  /** Why the attribute's own history isn't available (column missing in the table, offline snapshot, …). */
  attr_error: string | null;
}

export interface HistoryRowSource {
  /** `attribute`: the anomaly attribute (e.g. extract.description); its column is added to the query when it isn't price/outOfStock. */
  prefetch(retailer: string, productNos: string[], windowStart: string, windowEnd: string, attribute?: string | null): Promise<void>;
  rows(retailer: string, productNo: string, windowStart: string, windowEnd: string, attribute?: string | null): Promise<HistoryRowsResult>;
}

interface Entry { windowStart: string; windowEnd: string; fetchedAt: number; rows: HistoryRow[]; sql: string; params: Record<string, string>; attrColumn?: string | null; attrError?: string | null }

const TTL_MS = 6 * 3600_000;

export class DbxHistorySource implements HistoryRowSource {
  private mem = new Map<string, Entry>();
  constructor(private connect: () => SqlSource, private cacheDir = '.cache/dbx') {}

  private file(k: string) { return path.join(this.cacheDir, createHash('sha1').update(k).digest('hex') + '.json'); }
  private key(retailer: string, productNo: string, col: string | null) { return col ? `${retailer}|${productNo}|${col}` : `${retailer}|${productNo}`; }

  private async get(k: string): Promise<Entry | null> {
    const m = this.mem.get(k);
    if (m) return m;
    try { const e = JSON.parse(await readFile(this.file(k), 'utf8')) as Entry; this.mem.set(k, e); return e; } catch { return null; }
  }
  private fresh(e: Entry | null, ws: string, we: string) { return !!e && e.windowStart <= ws && e.windowEnd >= we && Date.now() - e.fetchedAt < TTL_MS; }

  private async fetch(retailer: string, productNos: string[], ws: string, we: string, col: string | null) {
    let q = buildHistoryQuery({ retailer, productNos, windowStart: ws, windowEnd: we, attrColumn: col });
    let attrError: string | null = null;
    const db = this.connect();
    try {
      let raw: any[];
      try { raw = await db.query<any>(q.sql, q.params); }
      catch (e) {
        if (!col || !isMissingColumnError(e)) throw e;
        // The table has no such field: keep the base history (price, availability) and say why the attribute's own is missing.
        attrError = `${col} is not a column of sku_detail_v2`;
        q = buildHistoryQuery({ retailer, productNos, windowStart: ws, windowEnd: we });
        raw = await db.query<any>(q.sql, q.params);
      }
      const by = new Map<string, HistoryRow[]>(productNos.map((p) => [p, []]));
      for (const r of raw) {
        const row: HistoryRow = { ...r, ts: new Date(r.ts).toISOString(), inserted_at: r.inserted_at ? new Date(r.inserted_at).toISOString() : null };
        by.get(r.product_no)?.push(row);
      }
      await mkdir(this.cacheDir, { recursive: true });
      for (const [p, rows] of by) {
        const e: Entry = { windowStart: ws, windowEnd: we, fetchedAt: Date.now(), rows, sql: q.sql, params: q.params, attrColumn: col, attrError };
        const k = this.key(retailer, p, col);
        this.mem.set(k, e);
        await writeFile(this.file(k), JSON.stringify(e));
      }
    } finally { await db.close(); }
  }

  async prefetch(retailer: string, productNos: string[], ws: string, we: string, attribute?: string | null) {
    const col = historyAttrColumn(attribute);
    const missing: string[] = [];
    for (const p of new Set(productNos)) if (!this.fresh(await this.get(this.key(retailer, p, col)), ws, we)) missing.push(p);
    for (let i = 0; i < missing.length; i += 200) await this.fetch(retailer, missing.slice(i, i + 200), ws, we, col);
  }

  async rows(retailer: string, productNo: string, ws: string, we: string, attribute?: string | null) {
    const t0 = Date.now();
    const col = historyAttrColumn(attribute);
    const k = this.key(retailer, productNo, col);
    let e = await this.get(k);
    const cached = this.fresh(e, ws, we);
    if (!cached) { await this.fetch(retailer, [productNo], ws, we, col); e = await this.get(k); }
    const rows = e!.rows.filter((r) => r.ts.slice(0, 10) >= ws && r.ts.slice(0, 10) <= we);
    const attrError = e!.attrError ?? null;
    return { rows, sql: e!.sql, params: e!.params, cached, ms: Date.now() - t0, attr_column: col && !attrError ? col : null, attr_error: attrError };
  }
}

/** Fixture source for tests/offline runs. */
export class StaticHistorySource implements HistoryRowSource {
  constructor(private data: Record<string, HistoryRow[]>) {}
  async prefetch() {}
  async rows(_r: string, productNo: string, _ws?: string, _we?: string, attribute?: string | null): Promise<HistoryRowsResult> {
    const rows = this.data[productNo] ?? [];
    const col = historyAttrColumn(attribute);
    const has = !!col && rows.some((r) => r.attr_value !== undefined);
    return { rows, sql: '-- static fixture', params: {}, cached: true, ms: 0, attr_column: has ? col : null, attr_error: col && !has ? 'fixture has no attribute values' : null };
  }
}

/**
 * Offline history from a previous POC run (poc/out/<anomaly>/<occ>/<idx>/report.json → history_rows).
 * Real Databricks rows captured earlier, already collapsed to as-of versions. For local development when
 * Databricks is unreachable; every result is labelled as a snapshot so it is never mistaken for a live query.
 */
export class PocSnapshotHistorySource implements HistoryRowSource {
  private data: Map<string, { rows: HistoryRow[]; capturedAt: string }> | null = null;
  constructor(private dir = 'poc/out') {}
  private async load() {
    if (this.data) return this.data;
    const { readdir, stat } = await import('node:fs/promises');
    this.data = new Map();
    for (const a of await readdir(this.dir).catch(() => [])) {
      if (a.startsWith('_')) continue;
      for (const o of await readdir(path.join(this.dir, a)).catch(() => [])) for (const i of await readdir(path.join(this.dir, a, o)).catch(() => [])) {
        const f = path.join(this.dir, a, o, i, 'report.json');
        try {
          const r = JSON.parse(await readFile(f, 'utf8'));
          if (!r.productNo || !Array.isArray(r.history_rows)) continue;
          const rows: HistoryRow[] = r.history_rows.map((h: any) => ({ id: `${r.productNo}/${h.ts}`, ts: h.ts, extract_price: h.extract_price, parsed_price: h.parsed_price, out_of_stock: h.oos,
            is_imputed: h.imputed, duplicate: null, url: null, screenshot_url: h.screenshot_url, product_no: r.productNo, store_no: null, variant: null, inserted_at: null }));
          this.data.set(r.productNo, { rows, capturedAt: (await stat(f)).mtime.toISOString() });
        } catch { /* skip */ }
      }
    }
    return this.data;
  }
  async prefetch() {}
  async rows(_retailer: string, productNo: string, _ws?: string, _we?: string, attribute?: string | null): Promise<HistoryRowsResult> {
    const e = (await this.load()).get(productNo);
    if (!e) throw new Error(`no POC snapshot for productNo ${productNo} (HISTORY_SOURCE=poc-snapshot covers POC samples only)`);
    const col = historyAttrColumn(attribute);
    return { rows: e.rows, sql: `-- OFFLINE SNAPSHOT: Databricks rows captured by the POC run at ${e.capturedAt}; not a live query.`, params: {}, cached: true, ms: 0,
      attr_column: null, attr_error: col ? 'the offline snapshot has price history only' : null };
  }
}

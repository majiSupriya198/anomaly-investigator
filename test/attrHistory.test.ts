import { describe, expect, it } from 'vitest';
import { analyzeAttrHistory, toAttrPoints, historyViewFor } from '../src/core/attrHistory.js';
import { buildHistoryQuery, historyAttrColumn, isMissingColumnError } from '../src/core/sql/history.js';
import { DbxHistorySource } from '../src/agents/historySource.js';
import { normalizeValue } from '../src/core/compare/values.js';
import type { HistoryRow } from '../src/core/history.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const row = (day: number, attr: string | null, extra: Partial<HistoryRow> = {}): HistoryRow => ({
  id: 'p1', ts: `2026-11-${String(day).padStart(2, '0')}T08:00:00.000Z`, extract_price: '9,99 €', parsed_price: 9.99, out_of_stock: null,
  is_imputed: false, duplicate: null, url: null, screenshot_url: `https://x/${day}.jpg`, product_no: 'p1', store_no: null, variant: null, inserted_at: null, attr_value: attr, ...extra,
});

describe('history query: attribute column', () => {
  it('adds the attribute column only for attributes the base query lacks, and validates it', () => {
    expect(historyAttrColumn('extract.price')).toBeNull();
    expect(historyAttrColumn('extract.outOfStock')).toBeNull();
    expect(historyAttrColumn('extract.description')).toBe('extract.description');
    expect(historyAttrColumn('`extract.gtin`')).toBe('extract.gtin');
    expect(historyAttrColumn('extract.x; DROP TABLE y')).toBeNull();
    const q = buildHistoryQuery({ retailer: 'Amazon-DE', productNos: ['p1'], windowStart: '2026-06-01', windowEnd: '2026-12-07', attrColumn: 'extract.description' });
    expect(q.sql).toContain('substr(CAST(d.extract.description AS STRING), 1, 1000) AS attr_value');
    expect(buildHistoryQuery({ retailer: 'r', productNos: ['p'], windowStart: 'a', windowEnd: 'b' }).sql).not.toContain('attr_value');
    expect(() => buildHistoryQuery({ retailer: 'r', productNos: ['p'], windowStart: 'a', windowEnd: 'b', attrColumn: 'd.x) --' })).toThrow(/invalid attribute column/);
  });

  it('falls back to the base query when the table has no such field', async () => {
    const sqls: string[] = [];
    const src = new DbxHistorySource(() => ({
      async query(sql: string) {
        sqls.push(sql);
        if (sql.includes('attr_value')) throw new Error('[UNRESOLVED_COLUMN] No such struct field bulletPoints');
        return [{ ...row(1, null), attr_value: undefined }];
      },
      async close() {},
    }) as any, await mkdtemp(path.join(tmpdir(), 'dbx-')));
    const r = await src.rows('Amazon-US', 'p1', '2026-06-01', '2026-12-07', 'extract.bulletPoints');
    expect(sqls).toHaveLength(2);
    expect(r.attr_column).toBeNull();
    expect(r.attr_error).toMatch(/not a column/);
    expect(r.rows).toHaveLength(1);
    expect(isMissingColumnError(new Error('network down'))).toBe(false);
  });
});

describe('attribute history analysis', () => {
  it('description (non-null): finds the start of the anomalous value, the previous value and the changes', () => {
    const rows = [row(1, 'Gentle cleansing gel for daily use.'), row(2, 'Gentle cleansing gel for daily use.'), row(3, 'Gentle cleansing gel for daily use.'),
      row(4, 'Product details see image'), row(5, 'Product details see image')];
    const pts = toAttrPoints(rows, 'long_text', (r) => r.attr_value);
    const st = analyzeAttrHistory(pts, '2026-11-05T09:00:00Z', 'long_text', 'non-null', normalizeValue('long_text', 'Product details see image'));
    expect(st.view).toBe('categorical');
    expect(st.first_failure_at_or_after?.ts.slice(0, 10)).toBe('2026-11-04');
    expect(st.last_success_before_anchor?.ts.slice(0, 10)).toBe('2026-11-03');
    expect(st.baseline_display).toBe('Gentle cleansing gel for daily use.');
    expect(st.value_changes).toBe(1);
    expect(st.distinct_values).toBe(2);
    expect(st.baseline_reliability).toBe('RELIABLE');
  });

  it('gtin (null-issues): absent values are the anomaly; identifiers compare normalised', () => {
    const rows = [row(1, '4005808123456'), row(2, '04005808123456'), row(3, '4005808123456'), row(4, null), row(5, '')];
    const pts = toAttrPoints(rows, 'identifier', (r) => r.attr_value);
    const st = analyzeAttrHistory(pts, '2026-11-05T09:00:00Z', 'identifier', 'null');
    expect(st.distinct_values).toBe(1);       // 13- and 14-digit forms are the same GTIN
    expect(st.absent).toBe(2);
    expect(st.first_failure_at_or_after?.ts.slice(0, 10)).toBe('2026-11-04');
    expect(st.success_pct).toBe(60);
  });

  it('unit price is numeric with a baseline; imputed rows are not crawls', () => {
    const rows = [row(1, '9,98 €/kg'), row(2, '9,98 €/kg'), row(3, '9,98 €/kg', { is_imputed: true }), row(4, '99,80 €/kg')];
    const pts = toAttrPoints(rows, 'unit_price', (r) => r.attr_value, undefined, { currency: 'EUR', decimal: ',' });
    const st = analyzeAttrHistory(pts, '2026-11-04T09:00:00Z', 'unit_price', 'non-null', normalizeValue('unit_price', '99,80 €/kg', { currency: 'EUR', decimal: ',' }));
    expect(historyViewFor('unit_price')).toBe('numeric');
    expect(st.real_crawls).toBe(3);
    expect(st.baseline_numeric).toBe(9.98);
    expect(pts.at(-1)!.numeric).toBe(99.8);
  });

  it('count-only net quantities are counted as unusable, not as values', () => {
    const pts = toAttrPoints([row(1, '500 ml'), row(2, '5 count')], 'quantity', (r) => r.attr_value);
    const st = analyzeAttrHistory(pts, '2026-11-02T09:00:00Z', 'quantity', 'non-null', normalizeValue('quantity', '5 count'));
    expect(st.unparseable).toBe(1);
    expect(st.unit).toBe('ml');
    expect(pts[0]!.numeric).toBe(500);
  });
});

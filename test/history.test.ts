import { describe, expect, it } from 'vitest';
import { analyzeHistory, toPoints, type HistoryRow } from '../src/core/history.js';

const row = (ts: string, price: string | null, o: Partial<HistoryRow> = {}): HistoryRow => ({
  id: `R/${ts.slice(0, 10)}/p`, ts, extract_price: price, parsed_price: null, out_of_stock: null, is_imputed: false, duplicate: null,
  url: 'u', screenshot_url: `s/${ts.slice(0, 10)}`, product_no: 'p', store_no: null, variant: null, inserted_at: ts, ...o,
});

describe('toPoints version collapsing (append-only table)', () => {
  it('uses the version inserted before asOf, keeps the newest for comparison', () => {
    const rows = [
      row('2026-11-24T01:35:00.000Z', '795€', { inserted_at: '2026-11-24T01:35:00.000Z' }),
      row('2026-11-24T01:35:00.000Z', '795€', { inserted_at: '2026-11-30T16:17:00.000Z', out_of_stock: 'dauerhaft ausverkauft' }),
    ];
    const [p] = toPoints(rows, '2026-11-26T07:53:00.000Z');
    expect(p.out_of_stock).toBeNull();
    expect(p.versions).toBe(2);
    expect(p.latest_version?.out_of_stock).toBe('dauerhaft ausverkauft');
  });
});

describe('analyzeHistory', () => {
  const pts = toPoints([
    ...['20', '21', '22', '23', '24', '25', '26'].map((d) => row(`2026-11-${d}T01:00:00.000Z`, '49,99€')),
    row('2026-11-27T01:00:00.000Z', '44,99€'),
    row('2026-11-28T01:00:00.000Z', '49,99€'),
    row('2026-11-29T01:00:00.000Z', '49,99€'),
    row('2026-11-30T01:00:00.000Z', null),
    row('2026-12-01T01:00:00.000Z', null),
    row('2026-12-02T01:00:00.000Z', null, { is_imputed: true }),
  ]);
  const s = analyzeHistory(pts, '2026-12-01T01:00:00.000Z', 'null');

  it('finds the start of the current failure streak and last success before it', () => {
    expect(s.first_failure_at_or_after?.ts).toBe('2026-11-30T01:00:00.000Z');
    expect(s.last_success_before_anchor?.ts).toBe('2026-11-29T01:00:00.000Z');
    expect(s.stable_baseline_value).toBe(49.99);
  });
  it('excludes imputed rows from real crawls and never uses future values for baseline', () => {
    expect(s.imputed_rows).toBe(1);
    expect(s.real_crawls).toBe(12);
    expect(s.baseline_reliability).toBe('RELIABLE');
  });
});

import { describe, it, expect } from 'vitest';
import { parseAnomalyFile, anomalyIdFrom } from '../src/server/upload.js';

const A = 'cb7481d1-bc69-4872-a931-25b95b1298bc', B = '19a7b5de-3a85-4923-8c8d-f93cabcd4c76', O = '2cab40fe-2e34-4254-b948-112a82cd5443';

describe('parseAnomalyFile', () => {
  it('reads a CSV with headers, occurrence and sample columns', () => {
    const r = parseAnomalyFile('a.csv', `anomaly_id,retailer,occurrence_id,sample\n${A},Media-Markt-DE,${O},3\n${B},Amazon-US,,\n`);
    expect(r.targets).toEqual([{ anomalyId: A, occurrenceId: O, evidenceIndex: 3, line: 2, meta: { retailer: 'Media-Markt-DE' } }, { anomalyId: B, line: 3, meta: { retailer: 'Amazon-US' } }]);
  });
  it('finds IDs in Anomaly Hub links, any column, semicolon-separated', () => {
    const r = parseAnomalyFile('a.csv', `Retailer;Link\nX;https://anomaly-hub.ef.uk.com/anomalies?anomaly=${A}\n`);
    expect(r.targets.map((t) => t.anomalyId)).toEqual([A]);
  });
  it('reads plain text and de-duplicates', () => {
    const r = parseAnomalyFile('ids.txt', `${A}\n${B}\n${A}\n`);
    expect(r.targets.map((t) => t.anomalyId)).toEqual([A, B]);
    expect(r.warnings.join()).toMatch(/duplicate/);
  });
  it('reads JSON arrays of objects or strings', () => {
    expect(parseAnomalyFile('a.json', JSON.stringify([{ id: A }, B])).targets.map((t) => t.anomalyId)).toEqual([A, B]);
    expect(parseAnomalyFile('a.json', JSON.stringify({ items: [{ anomalyId: B }] })).targets[0].anomalyId).toBe(B);
  });
  it('drops a sample number without an occurrence, with a warning', () => {
    const r = parseAnomalyFile('a.tsv', `anomaly_id\tsample\n${A}\t2\n`);
    expect(r.targets[0]).toEqual({ anomalyId: A, line: 2 });
    expect(r.warnings[0]).toMatch(/without occurrence_id/);
  });
  it('rejects Excel and files with no IDs', () => {
    expect(() => parseAnomalyFile('a.xlsx', '')).toThrow(/CSV/);
    expect(() => parseAnomalyFile('a.csv', 'a,b\n1,2\n')).toThrow(/No anomaly IDs/);
  });
  it('prefers ?anomaly= over other UUIDs in a link', () => {
    expect(anomalyIdFrom(`https://x/y/${O}?anomaly=${A}`)).toBe(A);
  });
});

describe('filterTargets on an Anomaly Hub export', async () => {
  const { filterTargets, summarizeTargets } = await import('../src/server/upload.js');
  const ids = ['a', 'b', 'c', 'd'].map((c) => `${c.repeat(8)}-0000-0000-0000-000000000000`);
  const csv = `id,retailer,attribute,page_type,issue_type,review_status\n${ids[0]},Walmart-US,extract.price,detail,null-issues,true_anomaly\n${ids[1]},Amazon-US,extract.price,search,null-issues,\n${ids[2]},Kohls-US,extract.imageUrl,detail,non-null-issues,\n${ids[3]},Amazon-JP,extract.price,detail,non-null-issues,\n`;
  const p = parseAnomalyFile('anomalies.csv', csv);
  it('defaults to price on detail pages, using the file columns', () => {
    expect(filterTargets(p.targets, {}).map((t) => t.anomalyId)).toEqual([ids[0], ids[3]]);
  });
  it('filters by review status and retailer', () => {
    expect(filterTargets(p.targets, { review: 'reviewed' }).map((t) => t.anomalyId)).toEqual([ids[0]]);
    expect(filterTargets(p.targets, { review: 'unreviewed', retailer: 'amazon' }).map((t) => t.anomalyId)).toEqual([ids[3]]);
    expect(filterTargets(p.targets, { attribute: 'all', page_type: 'all' })).toHaveLength(4);
  });
  it('summarises the file without calling the Hub', () => {
    const s = summarizeTargets(p.targets);
    expect(s).toMatchObject({ anomalies: 4, retailers: 4, has_metadata: true });
    expect(s.attribute[0]).toEqual({ value: 'extract.price', n: 3 });
  });
});

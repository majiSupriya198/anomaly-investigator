// POC step 7 (report): turn saved per-sample outputs into one readable investigation report.
// Reports only what the saved data shows; gaps are stated, never filled in.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { OUT, loadJson, saveText } from './common.js';

const fmt = (v: unknown) => (v === null || v === undefined ? 'NULL' : typeof v === 'string' ? `\`${v.slice(0, 60)}\`` : `\`${JSON.stringify(v)}\``);
const day = (ts?: string | null) => (ts ? ts.slice(0, 10) : '—');

/** Compress the as-of history into runs of identical values: "2026-06-01 → 2026-10-29  40,26€ ×120". */
function runs(rows: any[]) {
  const out: { from: string; to: string; value: string; n: number }[] = [];
  for (const r of rows) {
    const v = r.extract_price ?? (r.oos ? `NULL (OOS: ${r.oos.slice(0, 28)})` : 'NULL');
    const last = out.at(-1);
    if (last && last.value === v) { last.to = day(r.ts); last.n++; } else out.push({ from: day(r.ts), to: day(r.ts), value: v, n: 1 });
  }
  return out;
}

const lines: string[] = [];
const L = (s = '') => lines.push(s);
const summary = await loadJson<any[]>('_summary.json');

L('# POC investigation report: Media-Markt-DE');
L();
L(`Generated ${new Date().toISOString()} from \`poc/out/\`. Read-only run; nothing was written to Anomaly Hub.`);
L();
L('> **Vision status: mock.** No vision model key is configured, so screenshot findings are INCONCLUSIVE and every price sample falls to `NEEDS_MANUAL_REVIEW` (rule R1, identity unconfirmed). History, product data and screenshot selection below are real.');
L();
L('## Summary');
L();
L('| Anomaly / sample | Attribute | productNo | A (last ok) | B (first anomaly) | C (latest) | Success % | Baseline | Classification | Engineer (anomaly level) |');
L('|---|---|---|---|---|---|---|---|---|---|');
for (const s of summary) {
  const [a, , i] = s.rel.split('/');
  L(`| ${a.slice(0, 8)} / ${i} | ${s.attribute} | ${s.productNo} | ${s.A ?? '—'} | ${s.B ?? '—'} | ${s.C ?? '—'} | ${s.success_pct ?? '—'} | ${s.baseline ?? '—'} | ${s.classification}${s.root_cause ? ` / ${s.root_cause}` : ''} | ${s.engineer ?? 'not reviewed'} |`);
}
L();

for (const s of summary) {
  const r = await loadJson<any>(`${s.rel}/report.json`);
  const ctx = await loadJson<any>(`${s.rel}/context.json`);
  const anomaly = await loadJson<any>(`${ctx.sampleKey.anomalyId}/anomaly.json`);
  L(`## ${anomaly.retailer} · ${r.attribute} · sample ${ctx.sampleKey.evidenceIndex} · productNo ${r.productNo ?? '?'}`);
  L();
  L(`Anomaly \`${ctx.sampleKey.anomalyId}\` (${anomaly.issue_type}, Hub verdict ${anomaly.verdict}, engineer review: ${anomaly.review_status ?? 'none'}), occurrence \`${ctx.sampleKey.occurrenceId}\` at ${ctx.anomaly.occurrence_at}.`);
  L();
  L(`1. **Product:** ${r.productName ?? '?'} — productNo ${r.productNo} (docs_json metadata = extract: ${ctx.checks.productNo_metadata_vs_extract}). URL: ${r.productUrl ?? '?'}`);
  L(`2. **Attribute:** ${r.attribute}. Value in Hub evidence: ${fmt(ctx.evidence.attribute_value)}; page value recorded upstream: ${fmt(ctx.evidence.page_value)}.`);
  if (!r.history) {
    L(`3. **Detection:** anomaly first seen ${anomaly.first_seen_at}; this sample's crawl ${r.anchor}.`);
    L(`- Out of MVP scope (only price has rules). Upstream reasoning: ${String(r.upstream_reasoning ?? '').slice(0, 300)}`);
    L();
    continue;
  }
  const h = r.history;
  L(`3. **First detection for this product:** ${day(h.first_failure_at_or_after?.ts)} (start of the current streak, as-of ${r.as_of}). Anomaly row first seen ${day(anomaly.first_seen_at)}.`);
  L(`4. **History (Databricks, 6 months, as-of versions):** ${h.real_crawls} real crawls, ${h.imputed_rows} imputed, ${h.with_value} with a value, ${h.null_or_empty} NULL/empty, ${h.zero} zero → ${h.success_pct}% with value; ${h.missing_days} days without a crawl; baseline ${h.stable_baseline_value ?? '—'} (${h.baseline_reliability}). GCS cross-check: ${r.gcs_timeline.days_with_crawl} days with docs_json, ${r.dbx_vs_gcs_disagreements.length} disagreements on non-re-extracted days.`);
  const rr = runs(r.history_rows).slice(-6);
  L('   Recent value runs:');
  for (const x of rr) L(`   - ${x.from} → ${x.to}: ${x.value} ×${x.n}`);
  if (r.reextraction_changed.length) L(`   - ⚠ ${r.reextraction_changed.length} recent crawls were later re-extracted with a different value/OOS (e.g. ${day(r.reextraction_changed[0].ts)}: as-of ${fmt(r.reextraction_changed[0].as_of.price)}/${fmt(r.reextraction_changed[0].as_of.oos)} → latest ${fmt(r.reextraction_changed[0].latest.extract_price)}/${fmt(r.reextraction_changed[0].latest.out_of_stock)}).`);
  const sc = r.screenshots;
  const vis = (role: string) => r.vision.shots.find((x: any) => x.role === role);
  L(`5. **Screenshot A** (${day(sc.A?.ts)}, extracted ${fmt(sc.A?.value)}): ${sc.A?.url ?? 'none'} — vision: ${vis('A_previous_success')?.observations ?? '—'}`);
  L(`6. **Screenshot B** (${day(sc.B?.ts)}, extracted ${fmt(sc.B?.value)}): ${sc.B?.url ?? 'none'} — vision: ${(vis('anomaly_date') ?? vis('B_first_anomaly'))?.observations ?? '—'}`);
  L(`7. **Screenshot C** (${day(sc.C?.ts)}, extracted ${fmt(sc.C?.value)}): ${sc.C?.url ?? 'none'} — vision: ${vis('C_latest')?.observations ?? '—'}`);
  const d = r.decision;
  L(`8–9. **Root cause:** ${d.root_cause} (rule ${d.rule_id}) — ${d.reason}`);
  L(`10. **Classification:** **${d.classification}**, confidence ${d.confidence}. Action: ${d.recommended_action}`);
  L(`    Evidence completeness: ${Object.entries(d.evidence_completeness).map(([k, v]) => `${k}=${v ? '✓' : '✗'}`).join(', ')}`);
  if (h.notes.length) L(`    History notes: ${h.notes.join(' ')}`);
  L();
}

L('## Historical query (as run)');
L();
for (const f of (await readdir(path.join(OUT, '_dbx'))).filter((f) => f.startsWith('history_query_'))) {
  L('```sql');
  L((await readFile(path.join(OUT, '_dbx', f), 'utf8')).trim());
  L('```');
}
L();
L('## Known gaps');
L();
L('- Vision is mocked: no visual confirmation of product identity, loading state, OOS or visible price yet.');
L('- Only 1 of 41 occurrences of `19a7b5de` carries per-sample engineer labels; agreement can only be compared at the anomaly level until samples are labelled.');
L('- `task_audit` is not joined yet: a day with no row in `sku_detail_v2` is reported as "no crawl", not distinguished from a failed crawl.');
L('- Hub session token not configured; reads currently succeed anonymously (security gap reported to owners).');

const f = await saveText('REPORT.md', lines.join('\n') + '\n');
console.log('wrote', f);

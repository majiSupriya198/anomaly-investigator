// POC steps 4-7: history (Databricks + GCS), first detection, screenshots A/B/C, vision compare, deterministic decision, report.
// Reads contexts written by step1_hub_docs.ts.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabricksSource } from '../integrations/databricks.js';
import { buildHistoryQuery, minusDays } from '../core/sql/history.js';
import { analyzeHistory, toPoints, type HistoryRow, type HistoryStats } from '../core/history.js';
import { normalizePrice } from '../core/normalize/price.js';
import { gcsTimeline, type GcsDay } from '../integrations/gcsHistory.js';
import { fetchImage } from '../integrations/gcs.js';
import { heroCrop } from '../integrations/image.js';
import { type VisionProvider, type VisionShotInput } from '../integrations/vision.js';
import { createVisionProvider } from '../integrations/visionFactory.js';
import { decidePrice } from '../core/rules/decide.js';
import { retailerConfig } from '../core/config/retailers.js';
import { OUT, loadJson, saveJson, saveText } from './common.js';
import { writeFile, mkdir } from 'node:fs/promises';

const TODAY = new Date().toISOString().slice(0, 10);
const vision: VisionProvider = createVisionProvider();
if (vision.name === 'mock') console.warn('[vision] No vision key set (GEMINI_API_KEY or ANTHROPIC_API_KEY) — using MockVisionProvider (all screenshot findings INCONCLUSIVE).');

// ---- collect sample contexts
const contexts: { rel: string; ctx: any }[] = [];
for (const a of await readdir(OUT)) {
  if (a.startsWith('_')) continue;
  for (const o of await readdir(path.join(OUT, a)).catch(() => [])) {
    if (o.endsWith('.json')) continue;
    for (const i of await readdir(path.join(OUT, a, o))) contexts.push({ rel: `${a}/${o}/${i}`, ctx: await loadJson(`${a}/${o}/${i}/context.json`) });
  }
}
const isPrice = (attr: string) => attr.replace(/`/g, '') === 'extract.price';

// ---- step 4: one batched Databricks query per retailer for price samples
const priceCtx = contexts.filter((c) => isPrice(c.ctx.anomaly.attribute) && c.ctx.docs_json?.productNo);
const byRetailer = new Map<string, typeof priceCtx>();
priceCtx.forEach((c) => byRetailer.set(c.ctx.anomaly.retailer, [...(byRetailer.get(c.ctx.anomaly.retailer) ?? []), c]));
const dbxRows = new Map<string, HistoryRow[]>();
const db = DatabricksSource.fromEnv();
try {
  for (const [retailer, cs] of byRetailer) {
    const earliest = cs.map((c) => (c.ctx.docs_json.gatherTimestamp ?? c.ctx.crawl.date).slice(0, 10)).sort()[0];
    const q = buildHistoryQuery({ retailer, productNos: [...new Set(cs.map((c) => c.ctx.docs_json.productNo as string))], windowStart: minusDays(earliest, 183), windowEnd: TODAY });
    await saveText(`_dbx/history_query_${retailer}.sql`, `-- params: ${JSON.stringify(q.params)}\n${q.sql}\n`);
    const t0 = Date.now();
    const rows = await db.query<any>(q.sql, q.params);
    console.log(`[dbx] ${retailer}: ${rows.length} rows for ${cs.length} samples in ${Date.now() - t0} ms`);
    for (const r of rows) {
      const row: HistoryRow = { ...r, ts: new Date(r.ts).toISOString(), inserted_at: r.inserted_at ? new Date(r.inserted_at).toISOString() : null };
      dbxRows.set(r.product_no, [...(dbxRows.get(r.product_no) ?? []), row]);
    }
  }
} finally { await db.close(); }

// ---- steps 5-7 per sample
const summary: any[] = [];
for (const { rel, ctx } of contexts) {
  const attr: string = ctx.anomaly.attribute.replace(/`/g, '');
  const docs = ctx.docs_json;
  const shotB0: string | undefined = ctx.evidence.url ?? ctx.evidence.gather_screenshot_url;
  const anchor: string = docs?.gatherTimestamp ?? (ctx.crawl?.date ? ctx.crawl.date + 'T23:59:59Z' : ctx.anomaly.occurrence_at);
  const report: any = { sampleKey: ctx.sampleKey, attribute: attr, retailer: ctx.anomaly.retailer, productNo: docs?.productNo, productUrl: docs?.productUrl, productName: docs?.name, anchor };

  // Product identification (docs_json side; vision adds the screenshot side)
  const productIdDocs = docs ? (docs.productNo && docs.productNo === docs.extractProductNo ? 'MATCH' : 'UNCERTAIN') : 'UNCERTAIN';

  // GCS daily timeline (screenshot availability + docs_json cross-check)
  let gcs: GcsDay[] = [];
  if (ctx.crawl) gcs = await gcsTimeline({ retailer: ctx.crawl.retailer, pageType: ctx.crawl.pageType, objectId: ctx.crawl.id, from: minusDays(anchor, 183), to: TODAY });
  const gcsByDate = new Map(gcs.filter((d) => d.docsStatus === 200).map((d) => [d.date, d]));
  report.gcs_timeline = { days_checked: gcs.length, days_with_crawl: gcsByDate.size, reextracted_days: gcs.filter((d) => d.reextracted).length };

  if (!isPrice(attr)) {
    report.note = 'Attribute outside MVP scope (price). Investigation context only; no price rules applied.';
    report.evidence_value = String(ctx.evidence.attribute_value ?? '').slice(0, 300);
    report.upstream_reasoning = ctx.evidence.reasoning;
    await saveJson(`${rel}/report.json`, report);
    summary.push({ rel, attribute: attr, productNo: docs?.productNo, classification: 'OUT_OF_SCOPE', engineer: ctx.anomaly.review_status });
    continue;
  }

  // History analysis (Databricks primary)
  const rows = (dbxRows.get(docs.productNo) ?? []).filter((r) => !r.url || !docs.productUrl || r.url === docs.productUrl);
  const asOf = /Z|[+-]\d\d:\d\d$/.test(ctx.anomaly.occurrence_at) ? ctx.anomaly.occurrence_at : ctx.anomaly.occurrence_at + 'Z'; // Hub timestamps are UTC without suffix
  const points = toPoints(rows, new Date(asOf).toISOString());
  report.as_of = asOf;
  const mode = ctx.anomaly.issue_type === 'null-issues' ? 'null' : 'non-null';
  const hubValue = ctx.evidence.attribute_value;
  const stats: HistoryStats | null = points.length ? analyzeHistory(points, anchor, mode, normalizePrice(hubValue, 'EUR')) : null;
  report.history = stats;
  report.history_rows = points.map((p) => ({ ts: p.ts, extract_price: p.extract_price, parsed_price: p.parsed_price, oos: p.out_of_stock ? String(p.out_of_stock).slice(0, 40) : null, imputed: p.is_imputed, versions: p.versions, latest_version: p.latest_version, screenshot_url: p.screenshot_url }));
  report.reextraction_changed = points.filter((p) => p.latest_version && (String(p.latest_version.extract_price) !== String(p.extract_price) || String(p.latest_version.out_of_stock ?? null) !== String(p.out_of_stock ?? null)))
    .map((p) => ({ ts: p.ts, as_of: { price: p.extract_price, oos: p.out_of_stock }, latest: p.latest_version })).slice(-10);

  // Cross-check DBX vs GCS docs_json per day
  const disagreements = points.filter((p) => { const g = gcsByDate.get(p.ts.slice(0, 10)); return g && !g.reextracted && String(g.extractPrice ?? null) !== String(p.extract_price ?? null); })
    .map((p) => ({ date: p.ts.slice(0, 10), dbx: p.extract_price, gcs: gcsByDate.get(p.ts.slice(0, 10))!.extractPrice }));
  report.dbx_vs_gcs_disagreements = disagreements.slice(0, 20);

  // Screenshots A/B/C
  const shotFor = (ts?: string | null, url?: string | null) => url ?? (ts ? gcsByDate.get(ts.slice(0, 10))?.screenshotUrl : undefined);
  const A = stats?.last_success_before_anchor ? { url: shotFor(stats.last_success_before_anchor.ts, stats.last_success_before_anchor.screenshot_url), ts: stats.last_success_before_anchor.ts, value: stats.last_success_before_anchor.value } : null;
  const B = stats?.first_failure_at_or_after ? { url: shotFor(stats.first_failure_at_or_after.ts, stats.first_failure_at_or_after.screenshot_url), ts: stats.first_failure_at_or_after.ts, value: stats.first_failure_at_or_after.raw }
    : { url: shotB0, ts: anchor, value: hubValue };
  const C = stats?.latest ? { url: shotFor(stats.latest.ts, stats.latest.screenshot_url), ts: stats.latest.ts, value: stats.latest.raw } : null;
  report.screenshots = { A, B, C };

  const shots: VisionShotInput[] = [];
  const cropDir = path.join(OUT, rel, 'crops');
  await mkdir(cropDir, { recursive: true });
  // compare-v3: the primary screenshot is the Hub sample's own (anomaly-date) crawl, not the first failure in history.
  const D = { url: shotB0, ts: anchor, value: hubValue };
  for (const [role, s] of [['anomaly_date', D], ['A_previous_success', A], ['C_latest', C]] as const) {
    let image;
    if (s?.url) {
      const img = await fetchImage(s.url);
      if (img.data) { const c = await heroCrop(img.data, retailerConfig(ctx.anomaly.retailer).heroCropPx); image = { data: c.data, mediaType: c.mediaType }; await writeFile(path.join(cropDir, `${role}.jpg`), c.data); }
    }
    shots.push({ role, url: s?.url ?? '', crawledAt: s?.ts, image });
  }
  const v = await vision.compare({ retailer: ctx.anomaly.retailer, attribute: attr, productNo: docs.productNo, productName: docs.name, shots });
  report.vision = { provider: vision.name, ...v };

  const visionIdentity = v.shots.find((s) => s.role === 'anomaly_date')?.product_identity ?? 'UNCERTAIN';
  const productIdentity = productIdDocs === 'MATCH' && visionIdentity === 'MATCH' ? 'MATCH' : (visionIdentity === 'MISMATCH' ? 'MISMATCH' : 'UNCERTAIN');
  report.product_identification = { docs_json: productIdDocs, vision_B: visionIdentity, combined: productIdentity };

  const decision = decidePrice({
    extractedAtDetection: hubValue, extractedSource: 'hub_evidence', screenshot: { url: shotB0 ?? null, ts: anchor, dateMatches: true }, extractedLatest: C?.value, productIdentity, history: stats, vision: v,
    retailer: ctx.anomaly.retailer, attribute: 'extract.price', currency: retailerConfig(ctx.anomaly.retailer).currency,
  });
  report.decision = decision;
  report.engineer_label = ctx.engineer_sample_label ?? { anomaly_level_review_status: ctx.anomaly.review_status };
  await saveJson(`${rel}/report.json`, report);
  summary.push({ rel, attribute: attr, productNo: docs.productNo, A: A?.ts?.slice(0, 10), B: B.ts?.slice(0, 10), C: C?.ts?.slice(0, 10), success_pct: stats?.success_pct, baseline: stats?.stable_baseline_value,
    classification: decision.classification, root_cause: decision.root_cause, confidence: decision.confidence, rule: decision.rule_id, engineer: ctx.anomaly.review_status });
}
await saveJson('_summary.json', summary);
console.table(summary.map(({ rel, ...s }) => s));

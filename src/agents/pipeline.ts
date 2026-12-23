// Orchestrates the agents for one sample. Each agent is independent and replaceable (Hub, SQL, vision are injected).
import { retailerConfig } from '../core/config/retailers.js';
import type { SampleKey } from '../core/types.js';
import type { Decision } from '../core/rules/decide.js';
import type { HubSource } from '../integrations/hub.js';
import type { VisionProvider } from '../integrations/vision.js';
import type { HistoryRowSource } from './historySource.js';
import { investigationAgent, type SampleContext } from './investigation.js';
import { historyAgent, type HistoryFindings } from './history.js';
import { screenshotAgent, type ScreenshotFindings } from './screenshots.js';
import { productIdAgent, type ProductIdFindings } from './productId.js';
import { anomalyDateEvidence, rootCauseAgent, type AnomalyDateEvidence } from './rootCause.js';
import { archiveUrlFor, reinvestigationAgent, shouldReinvestigate, type ReinvestigationFindings } from './reinvestigate.js';
import { attributeSpec, normalizeValue, SUPPORTED_ATTRIBUTES } from '../core/compare/values.js';
import { domEvidence, type DomEvidence } from '../core/evidence/dom.js';
import { jsonLdEvidence, jsonLdSources, ldNorm, sameLdValue, type JsonLdEvidence } from '../core/evidence/jsonld.js';
import { fetchArchiveHtml } from '../integrations/gcs.js';
import { reasonCheckAgent, type ReasonFindings } from './reasonCheck.js';
import { assessReason, isNullIssue } from '../core/evidence/aiReason.js';
import { runAgent } from './envelope.js';
import type { AgentRun } from './envelope.js';

// compare-v4: all detail-page attributes except imageUrl (attribute registry in core/compare/values.ts), the archived HTML
// for values that are often only in the page source, and the team's false-positive rules (config/fp-feedback-rules.json).
// compare-v3 compared the extracted value with the screenshot of the SAME (anomaly-date) crawl for price, availability, rating, count.
export const PIPELINE_VERSION = 'compare-v4';
export const IN_SCOPE_ATTRIBUTES = new Set(SUPPORTED_ATTRIBUTES);
export const IN_SCOPE_PAGE_TYPES = new Set(['detail']);

export interface PipelineDeps { hub: HubSource; history: HistoryRowSource; vision: VisionProvider; today: string; cropDir: (key: SampleKey) => string; gcs?: boolean }

export interface InvestigationOutcome {
  status: 'COMPLETED' | 'OUT_OF_SCOPE' | 'FAILED';
  context: SampleContext | null;
  history: HistoryFindings | null;
  screenshots: ScreenshotFindings | null;
  product: ProductIdFindings | null;
  decision: Decision | null;
  anomaly_date: AnomalyDateEvidence | null;
  dom: DomEvidence | null;
  /** Product JSON-LD in the archived page of the same crawl (null and non-null anomalies). */
  jsonld: JsonLdEvidence | null;
  /** Null anomalies: the detector's reason, the second look at the screenshot, and whether the evidence supports the reason. */
  reason_check: ReasonFindings | null;
  stage: 1 | 2;
  reinvestigation: ReinvestigationFindings | null;
  runs: AgentRun<unknown, unknown>[];
  error?: string;
}

export async function investigate(deps: PipelineDeps, key: SampleKey): Promise<InvestigationOutcome> {
  const runs: AgentRun<unknown, unknown>[] = [];
  const out: InvestigationOutcome = { status: 'FAILED', context: null, history: null, screenshots: null, product: null, decision: null, anomaly_date: null, dom: null, jsonld: null, reason_check: null, stage: 1, reinvestigation: null, runs };

  const inv = await investigationAgent(deps.hub, key); runs.push(inv);
  if (!inv.data) return { ...out, error: inv.errors.join('; ') };
  const ctx = (out.context = inv.data);
  if (!IN_SCOPE_ATTRIBUTES.has(ctx.attribute) || !IN_SCOPE_PAGE_TYPES.has(ctx.anomaly.page_type)) return { ...out, status: 'OUT_OF_SCOPE' };

  const hist = await historyAgent(deps.history, ctx, deps.today, { gcs: deps.gcs }); runs.push(hist);
  out.history = hist.data;
  // Pin the comparison to the anomaly-date crawl: its screenshot and the value stored for it.
  const ad = (out.anomaly_date = anomalyDateEvidence(ctx, out.history));
  const primary = ad.screenshot.url ? { url: ad.screenshot.url, ts: ad.screenshot.ts, value: ad.extracted.value ?? null } : null;
  const sc = await screenshotAgent(deps.vision, ctx, primary, { A: out.history?.screenshots.A ?? null, C: out.history?.screenshots.C ?? null }, deps.cropDir(key)); runs.push(sc);
  out.screenshots = sc.data;
  const pid = await productIdAgent(ctx, sc.data); runs.push(pid);
  out.product = pid.data;
  // Attributes that often live only in the page source: read the archived HTML of the same crawl.
  const spec = attributeSpec(ctx.attribute);
  const url = archiveUrlFor(ad.screenshot.url) ?? (ctx.crawl?.date === ad.date ? ctx.crawl.archiveUrl : null);
  if (spec?.dom) {
    const dr = await runAgent('dom_check', { url, attribute: ctx.attribute }, async ({ notes }) => {
      if (!url) { notes.push('no archived page URL for the anomaly-date crawl'); return { status: 'INCONCLUSIVE', data: domEvidence(null, null, spec.kind, ad.extracted.value) }; }
      const r = await fetchArchiveHtml(url);
      const { currency, decimal } = retailerConfig(ctx.anomaly.retailer);
      const d = domEvidence(r.html, r.status, spec.kind, ad.extracted.value, { currency, decimal });
      notes.push(d.note);
      return { status: d.page_ok ? 'OK' : 'INCONCLUSIVE', data: d };
    });
    runs.push(dr);
    out.dom = dr.data;
  }
  // Null anomalies: test the detector's explanation on the same screenshot.
  if (isNullIssue(ctx.anomaly.issue_type)) {
    const rr = await reasonCheckAgent(deps.vision, ctx, out.screenshots, ad); runs.push(rr);
    out.reason_check = rr.data;
  }
  // Product JSON-LD of the same crawl, for every attribute schema.org has a property for. The page is not fetched from the
  // retailer again: this is the HTML the crawler archived. A page that can't be read never fails or delays the sample.
  if (jsonLdSources(ctx.attribute)) {
    const jr = await runAgent('jsonld_check', { url, attribute: ctx.attribute }, async ({ notes }) => {
      const r = url ? await fetchArchiveHtml(url).catch(() => ({ status: 0, html: null })) : { status: 0, html: null };
      const S = out.screenshots?.vision.analysed === false ? undefined : out.screenshots?.vision.shots.find((x) => x.role === 'anomaly_date' && x.available);
      const { currency, decimal } = retailerConfig(ctx.anomaly.retailer);
      const d = jsonLdEvidence({ html: r.html, httpStatus: r.status || null, attribute: ctx.attribute, extracted: ad.extracted.value, seen: S?.visible_attribute_value,
        productNo: ctx.productNo ?? ctx.docs?.productNo, url: ctx.docs?.productUrl, names: [ctx.docs?.name, S?.product_identity === 'MATCH' ? S.visible_product_name : null], gtin: ctx.docs_extract?.gtin, currency, decimal, retailer: ctx.anomaly.retailer });
      notes.push(d.note);
      return { status: d.status === 'DOM_UNAVAILABLE' ? 'INCONCLUSIVE' : 'OK', data: d };
    });
    runs.push(jr);
    out.jsonld = jr.data;
  }
  const rc = await rootCauseAgent(ctx, out.history, out.screenshots, out.product, null, ad, 'root_cause', out.dom, out.reason_check, out.jsonld); runs.push(rc);
  out.decision = rc.data;
  if (!rc.data) return { ...out, status: 'FAILED', error: rc.errors.join('; ') || undefined };

  // Second stage: only for manual-review outcomes with a specific open question an automated step can answer.
  if (shouldReinvestigate(rc.data)) {
    const re = await reinvestigationAgent(deps.vision, ctx, out.history, out.screenshots, rc.data, ad); runs.push(re);
    if (re.data) {
      out.reinvestigation = re.data;
      let sc2 = out.screenshots;
      const rv = re.data.vision_recheck;
      const rB = rv?.verdict === 'CONCLUSIVE' ? rv.shots.find((x) => x.role === 'anomaly_date') : undefined;
      if (sc2 && rB) sc2 = { ...sc2, vision: { ...sc2.vision, verdict: 'CONCLUSIVE', model_confidence: rv!.model_confidence, shots: (sc2.vision.shots.some((x) => x.role === 'anomaly_date') ? sc2.vision.shots.map((x) => (x.role === 'anomaly_date' ? rB : x)) : [rB, ...sc2.vision.shots]) } };
      const pid2 = await productIdAgent(ctx, sc2, re.data.page_B, 'product_identification_stage2'); runs.push(pid2);
      const rc2 = await rootCauseAgent(ctx, out.history, sc2, pid2.data, re.data.page_B, ad, 'root_cause_stage2', out.dom, out.reason_check, out.jsonld); runs.push(rc2);
      if (rc2.data) { out.product = pid2.data; out.decision = rc2.data; out.stage = 2; if (isNullIssue(ctx.anomaly.issue_type)) out.screenshots = sc2; }
    }
  }
  if (out.reason_check && out.decision) {
    const shot = out.screenshots?.vision.analysed === false ? null : out.screenshots?.vision.shots.find((x) => x.role === 'anomaly_date');
    const ld = out.jsonld, claimed = out.reason_check.reason.claimed_value;
    const dom = ld?.value ? { value: ld.value, agrees: !!claimed && !!spec && sameLdValue(spec.kind, normalizeValue(spec.kind, claimed), ldNorm(spec.kind, ld.value, {})) === 'MATCH' } : null;
    out.reason_check = { ...out.reason_check, assessment: assessReason(out.reason_check.reason, out.decision, shot, out.reason_check.check, spec?.label ?? ctx.attribute, dom) };
  }
  return { ...out, status: 'COMPLETED' };
}

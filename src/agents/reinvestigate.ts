// Second-stage investigation. Runs only when the first decision is NEEDS_MANUAL_REVIEW, and only acts on the specific
// open questions that decision reported. Each question maps to a concrete evidence-gathering step; questions with no
// automated step (e.g. an unconfirmed retailer rule) are reported, not retried.
import { crawlRefFromUrl, fetchArchiveHtml, fetchImage } from '../integrations/gcs.js';
import { parsePage, type PageEvidence } from '../core/evidence/page.js';
import { retailerConfig } from '../core/config/retailers.js';
import type { Decision, OpenQuestion } from '../core/rules/decide.js';
import type { VisionProvider, VisionResult } from '../integrations/vision.js';
import type { SampleContext } from './investigation.js';
import type { HistoryFindings } from './history.js';
import type { ScreenshotFindings } from './screenshots.js';
import { heroCrop, pageTiles } from '../integrations/image.js';
import { runAgent } from './envelope.js';
import type { AnomalyDateEvidence } from './rootCause.js';
import { attributeSpec } from '../core/compare/values.js';
import { isNullIssue } from '../core/evidence/aiReason.js';

export interface ReinvestigationFindings {
  stage1: { classification: string; root_cause: string; rule_id: string; reason: string; open_questions: OpenQuestion[]; missing_evidence: string[] };
  steps: { question: OpenQuestion; action: string; result: string }[];
  page_B: PageEvidence | null;
  page_C: PageEvidence | null;
  vision_recheck: VisionResult | null;
  unresolvable: OpenQuestion[];
}

const NEEDS_ARCHIVE: OpenQuestion[] = ['IDENTITY_UNCONFIRMED', 'ATTRIBUTE_VISIBILITY_UNKNOWN', 'AVAILABILITY_UNKNOWN', 'PAGE_STATE_UNKNOWN'];
export const shouldReinvestigate = (d: Decision | null) => !!d && d.classification === 'NEEDS_MANUAL_REVIEW' && d.open_questions.some((q) => q !== 'RETAILER_RULE_MISSING');

/** Archive URL for a crawl, from its screenshot (or any crawl object) URL. */
export function archiveUrlFor(url: string | null | undefined): string | null {
  return url ? crawlRefFromUrl(url)?.archiveUrl ?? null : null;
}

export function reinvestigationAgent(vision: VisionProvider, ctx: SampleContext, h: HistoryFindings | null, s: ScreenshotFindings | null, stage1: Decision, ad: AnomalyDateEvidence) {
  return runAgent('reinvestigation', { sampleKey: ctx.sampleKey, open_questions: stage1.open_questions }, async ({ notes }) => {
    const qs = stage1.open_questions;
    const steps: ReinvestigationFindings['steps'] = [];
    const cfg = retailerConfig(ctx.anomaly.retailer);
    const load = async (url: string | null) => {
      if (!url) return null;
      const r = await fetchArchiveHtml(url);
      return parsePage(r.html, { url, status: r.status, productNo: ctx.productNo, oosPhrases: cfg.oosPhrases });
    };
    let page_B: PageEvidence | null = null, page_C: PageEvidence | null = null, recheck: VisionResult | null = null;

    // The archived page of the anomaly-date crawl only (never another day's crawl).
    const bUrl = archiveUrlFor(ad.screenshot.url) ?? (ctx.crawl?.date === ad.date ? ctx.crawl.archiveUrl : null);
    if (qs.some((q) => NEEDS_ARCHIVE.includes(q))) {
      page_B = await load(bUrl);
      const res = !bUrl ? 'no archive URL for the anomaly-date crawl' : !page_B || page_B.page_state === 'UNAVAILABLE' ? `archive unavailable (HTTP ${page_B?.http_status})`
        : `page ${page_B.page_state.toLowerCase()}; product number in page: ${page_B.product_number_in_page}; structured hero offer: ${page_B.jsonld.hero_offer ? `${page_B.jsonld.hero_offer.price ?? 'no price'} ${page_B.jsonld.hero_offer.availability ?? ''}` : 'none'}; out-of-stock phrases: ${page_B.oos_phrases_found.map((f) => `"${f.phrase}"`).join(', ') || 'none'}`;
      for (const q of qs.filter((x) => NEEDS_ARCHIVE.includes(x))) steps.push({ question: q, action: 'read the archived page of the detection crawl', result: res });
    }
    if (qs.includes('PAGE_NOT_LOADED')) {
      page_C = await load(archiveUrlFor(h?.screenshots.C?.url));
      steps.push({ question: 'PAGE_NOT_LOADED', action: 'read the archived page of the latest crawl', result: page_C ? `latest crawl page ${page_C.page_state.toLowerCase()}` : 'no latest-crawl archive' });
    }
    // Targeted re-look at the anomaly-date screenshot with the specific question (only with a real vision model).
    if (qs.includes('ATTRIBUTE_VISIBILITY_UNKNOWN') && vision.name !== 'mock' && ad.screenshot.url) {
      const img = await fetchImage(ad.screenshot.url);
      if (img.data) {
        const spec = attributeSpec(ctx.attribute);
        // Full-page attributes sit below the buy box: re-read the whole page, not the hero crop. Null anomalies only for now,
        // so stored non-null decisions stay reproducible.
        const whole = isNullIssue(ctx.anomaly.issue_type) && spec?.region === 'full' ? await pageTiles(img.data) : null;
        const c = await heroCrop(img.data, cfg.heroCropPx);
        recheck = await vision.compare({ retailer: ctx.anomaly.retailer, attribute: ctx.attribute, attributeLabel: spec?.label, attributeHint: spec?.visionHint, productNo: ctx.productNo ?? undefined, productName: ctx.docs?.name,
          focus: `Earlier analysis could not read the ${spec?.label ?? ctx.attribute} of the hero product. ${whole ? 'Look through the whole page' : 'Look only at the main product area'}: is it displayed (read it exactly), genuinely absent (quote what shows that), or unreadable? Is the product marked out of stock? ${stage1.missing_evidence.join('; ')}`,
          shots: [{ role: 'anomaly_date', url: ad.screenshot.url, crawledAt: ad.screenshot.ts ?? undefined, image: { data: c.data, mediaType: c.mediaType }, ...(whole ? { images: whole.tiles.map((d) => ({ data: d, mediaType: 'image/jpeg' })), coverage: whole.coverage } : {}) }] });
        steps.push({ question: 'ATTRIBUTE_VISIBILITY_UNKNOWN', action: 'targeted vision re-check of the anomaly-date screenshot', result: `${recheck.verdict}: ${recheck.screenshot_comparison_summary}` });
      }
    }
    const unresolvable = qs.filter((q) => q === 'RETAILER_RULE_MISSING');
    if (unresolvable.length) notes.push('Retailer behaviour is not confirmed in configuration; this needs an engineer-approved rule, not more AI analysis.');
    const data: ReinvestigationFindings = {
      stage1: { classification: stage1.classification, root_cause: stage1.root_cause, rule_id: stage1.rule_id, reason: stage1.reason, open_questions: qs, missing_evidence: stage1.missing_evidence },
      steps, page_B, page_C, vision_recheck: recheck, unresolvable,
    };
    return { status: steps.length ? 'OK' : 'INCONCLUSIVE', data };
  });
}

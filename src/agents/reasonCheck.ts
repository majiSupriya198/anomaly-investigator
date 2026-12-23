// Reason Check Agent (null anomalies only): tests the detector's explanation on the anomaly-date screenshot.
// The first reading is blind, so the reason can't bias it. This second, targeted look runs only when it can change or
// firm up the result: the detector and the blind reading disagree, or a missing value still has to be told apart from a
// closed section. It reports what it sees; core/rules/decide.ts decides.
import { readFile } from 'node:fs/promises';
import { fetchArchiveHtml } from '../integrations/gcs.js';
import type { ClaimCheck, VisionProvider, VisionShotFinding } from '../integrations/vision.js';
import { parseAiReason, type AiReason, type ReasonAssessment } from '../core/evidence/aiReason.js';
import { structuredValue, textInSource, textMarkup } from '../core/evidence/dom.js';
import { attributeSpec, compareValues, normalizeValue } from '../core/compare/values.js';
import { guidanceFor } from '../core/config/guidance.js';
import type { SampleContext } from './investigation.js';
import type { ScreenshotFindings } from './screenshots.js';
import type { AnomalyDateEvidence } from './rootCause.js';
import { archiveUrlFor } from './reinvestigate.js';
import { runAgent } from './envelope.js';

/** Team decision, 2026-12-22 (ASDA acf2cc72). */
const BULLET_RULE = 'Bullet points must have a visible bullet marker (such as •, -, * or a tick) in front of each item. Short sentences run together in a paragraph, or plain lines without markers, are not bullet points: use EXCLUDED_BY_RULE.';

export interface ReasonFindings {
  reason: AiReason;
  /** Why the second look ran, or why it wasn't needed. */
  trigger: string;
  candidate: string | null;          // the text the second look was asked about
  check: ClaimCheck | null;
  claimed_in_source: boolean | null; // the detector's text occurs in the archived page of the same crawl
  structured_value: string | null;   // schema.org value of this attribute for the product, when the page has one
  /** Bullet points: whether the page source marks the text up as a list or as one paragraph. */
  list_markup?: ReturnType<typeof textMarkup>;
  assessment: ReasonAssessment | null;
}

/** Whether a second look is needed, and what to ask about. Pure, so the trigger rules are testable. */
export function claimQuestion(r: AiReason, S: VisionShotFinding | undefined, attribute: string): { ask: boolean; candidate: string | null; why: string } {
  const spec = attributeSpec(attribute);
  if (!spec || !S || !S.available) return { ask: false, candidate: null, why: 'the anomaly-date screenshot was not read' };
  if (S.website_error !== 'NONE' || S.page_loading_status !== 'FULLY_LOADED' || S.overlay_hides_attribute) return { ask: false, candidate: null, why: 'the page did not load properly, so a second look would not help' };
  // Yes/no readings, availability and variant selectors have no text to look for.
  if (['flag', 'availability', 'variants'].includes(spec.kind)) return { ask: false, candidate: null, why: `a ${spec.label} reading needs no text check` };
  const state = S.value_state ?? (S.attribute_visibility === 'VISIBLE' ? 'DISPLAYED' : S.attribute_visibility === 'NOT_VISIBLE' ? 'ABSENT' : 'UNREADABLE');
  const claims = r.claim === 'VALUE_ON_PAGE';
  // Both found a value: only worth a second look when they found different ones.
  const sameValue = claims && (!r.claimed_value || compareValues(spec.kind, normalizeValue(spec.kind, r.claimed_value), normalizeValue(spec.kind, S.visible_attribute_value)) === 'MATCH');
  if (state === 'DISPLAYED' && claims && !sameValue) return { ask: true, candidate: S.visible_attribute_value, why: 'the detector and the screenshot reading found different values' };
  if (state === 'DISPLAYED') return claims
    ? { ask: false, candidate: null, why: 'the detector and the screenshot reading both found the same value' }
    : { ask: true, candidate: S.visible_attribute_value, why: 'the screenshot reading found a value the detector did not report' };
  if (claims) return { ask: true, candidate: r.claimed_value, why: 'the detector reported a value the screenshot reading did not find' };
  if (state === 'UNREADABLE') return { ask: true, candidate: null, why: 'the first reading could not tell whether the value is shown' };
  if (!spec.absenceIsEvidence || !S.absence_evidence) return { ask: true, candidate: null, why: 'checking whether the missing value could sit in a closed section' };
  return { ask: false, candidate: null, why: 'the screenshot explains why the value is missing' };
}

export function reasonCheckAgent(vision: VisionProvider, ctx: SampleContext, s: ScreenshotFindings | null, ad: AnomalyDateEvidence) {
  const reason = parseAiReason(ctx.evidence);
  return runAgent('reason_check', { sampleKey: ctx.sampleKey, reason }, async ({ notes }) => {
    const spec = attributeSpec(ctx.attribute);
    const S = s?.vision.analysed === false ? undefined : s?.vision.shots.find((x) => x.role === 'anomaly_date');
    let q = claimQuestion(reason, S, ctx.attribute);
    const data: ReasonFindings = { reason, trigger: q.why, candidate: q.candidate, check: null, claimed_in_source: null, structured_value: null, assessment: null };
    // A crawl that has a value isn't a null case; the normal comparison handles it.
    if (spec && normalizeValue(spec.kind, ad.extracted.value).state !== 'ABSENT') { data.trigger = 'the crawler has a value for this crawl, so the normal comparison applies'; return { status: 'OK', data }; }
    notes.push(`Detector reason: ${reason.claim.toLowerCase().replace(/_/g, ' ')}. ${q.ask ? 'Second look' : 'No second look'}: ${q.why}.`);
    const url = archiveUrlFor(ad.screenshot.url);
    const bullets = ctx.attribute === 'extract.bulletPoints' ? S?.visible_attribute_value ?? reason.claimed_value : null;
    const html = url && (q.ask || bullets) ? (await fetchArchiveHtml(url)).html : null;
    if (html && bullets) { data.list_markup = textMarkup(html, bullets); if (data.list_markup) notes.push(`Page source: ${{ LIST: 'the text is a real list', MARKED: 'the text has bullet characters', PARAGRAPH: 'the text is one paragraph without bullet markers', LINES: 'the text is on separate lines without list markup' }[data.list_markup]}.`); }
    // Separate lines without list markup: only the screenshot shows whether each has a bullet marker.
    if (!q.ask && data.list_markup === 'LINES') { q = { ask: true, candidate: bullets, why: 'checking whether the lines have bullet markers' }; data.trigger = q.why; data.candidate = bullets; }
    if (!q.ask || !spec) return { status: 'OK', data };

    if (html) {
      if (reason.claimed_value) data.claimed_in_source = textInSource(html, reason.claimed_value);
      data.structured_value = structuredValue(html, ctx.attribute);
    }
    const files = s?.shots.find((x) => x.role === 'anomaly_date')?.crop_files ?? [];
    if (!vision.checkClaim || vision.name === 'mock' || !files.length) { notes.push('No vision model available for the second look.'); return { status: 'INCONCLUSIVE', data }; }
    const images = await Promise.all(files.map(async (f) => ({ data: await readFile(f), mediaType: 'image/jpeg' })));
    data.check = await vision.checkClaim({
      retailer: ctx.anomaly.retailer, attribute: ctx.attribute, attributeLabel: spec.label, attributeHint: spec.visionHint,
      guidance: [...(ctx.attribute === 'extract.bulletPoints' ? [BULLET_RULE] : []), ...guidanceFor(ctx.attribute, 12).map((g) => g.text)], productName: ctx.docs?.name, productNo: ctx.productNo ?? undefined,
      candidate: q.candidate, detectorNotes: reason.claim === 'NO_ANALYSIS' ? null : reason.text, images, coverage: s?.coverage ?? undefined,
    });
    notes.push(`Second look: ${data.check.explanation}`);
    return { status: 'OK', data };
  });
}

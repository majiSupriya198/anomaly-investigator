// The detector's explanation of a null anomaly ("AI-detected reason"): what it claims, and whether our evidence supports it.
// The reason only directs the investigation (what to look for). It never decides a classification: the decision rules use the
// screenshot, and the reason is then judged against that decision's evidence.
import type { HubEvidence } from '../types.js';
import type { ClaimCheck, VisionShotFinding } from '../../integrations/vision.js';

export type ReasonClaim =
  | 'VALUE_ON_PAGE'     // the detector saw a value the crawler missed
  | 'NOT_ON_PAGE'       // the detector found no value on the page
  | 'OUT_OF_STOCK'      // no value because the product can't be bought
  | 'RENDERING_ISSUE'   // empty, greyed-out or blocked page
  | 'NO_ANALYSIS'       // the detector's own analysis failed: there is no reason to check
  | 'UNCLEAR';

export interface AiReason { text: string | null; claim: ReasonClaim; claimed_value: string | null; detected_via: string | null;
  /** What the detector expects of a valid value: the headings its reason names (expected or ruled out) and its rule statement. */
  expected_in?: string[]; expectation?: string | null }

export type ReasonStatus = 'SUPPORTED' | 'NOT_SUPPORTED' | 'NOT_VERIFIED' | 'NO_REASON';
export interface ReasonAssessment { status: ReasonStatus; explanation: string }

const EMPTY_VALUE = /^(none|null|undefined|n\/a|nan|absent|not found|false|-|,)?$/i;
const FAILED = /neither\b[^|]*\b(succeeded|produced|result)|analysis failed|could not be (analy[sz]ed|validated)/i;
const RENDERING = /\b(content|page|markdown|screenshots?|html)\b[^.|]{0,40}\b(is|are|was|were|appears?)\b[^.|]{0,15}\b(empty|blank)\b|gr[ea]y(ed)?[- ]out|skeleton|spinner|captcha|access denied|(not|n't|never) (fully |completely )?(load(ed)?|render(ed)?)\b|error page/i;
const OOS = /out[- ]of[- ]stock|sold[- ]out|currently unavailable|no longer available|rupture de stock|ausverkauft|niet leverbaar|uitverkocht|agotado|esaurito/i;
const NOT_OOS = /\b(not|isn't|is not|n't) (marked |shown |listed )?(as )?(out[- ]of[- ]stock|sold[- ]out)/i;

/** Words that describe a page still loading, not a page without the value. */
export const LOADING_WORDS = /skeleton|placeholder|spinner|still loading|loading (block|state|area|bar)|not (yet |fully )?(loaded|rendered)(?! as\b)|gr[ea]y(ed)?[- ](out|block|box|area)/i;

export const isNullIssue = (issueType: string | null | undefined) => issueType === 'null-issues';

const HEADING_AFTER = /["'“‘]([^"'“”‘’|]{2,40})["'”’]\s+(?:heading|section|field|label|tab|accordion|area)/gi;
const HEADING_BEFORE = /(?:heading|section|field|under|titled|labell?ed|like)\s+(?:called |titled |named )?["'“‘]([^"'“”‘’|]{2,40})["'”’]/gi;
/** The part of the reason that says what a valid value looks like, and the headings it should sit under. */
export function parseExpectation(text: string | null): { expected_in: string[]; expectation: string | null } {
  if (!text || FAILED.test(text)) return { expected_in: [], expectation: null };
  const names = [...text.matchAll(HEADING_AFTER), ...text.matchAll(HEADING_BEFORE)].map((m) => m[1]!.trim());
  const seen = new Set<string>();
  const expected_in = names.filter((n) => { const k = n.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 5);
  const parts = text.split('|').map((x) => x.trim()).filter(Boolean);
  const rule = parts.find((x) => /^rule compliance/i.test(x))?.replace(/^rule compliance\s*\((yes|no)\)\s*:\s*/i, '');
  return { expected_in, expectation: (rule || parts[0] || '').slice(0, 500) || null };
}

export function parseAiReason(e: HubEvidence | null | undefined): AiReason {
  const text = typeof e?.reasoning === 'string' && e.reasoning.trim() ? e.reasoning.trim() : null;
  const raw = e?.attribute_value ?? null;
  const claimed = raw === null || EMPTY_VALUE.test(String(raw).trim()) ? null : String(raw).trim();
  const presence = String(e?.presence ?? '').toLowerCase();
  const base = { text, claimed_value: claimed, detected_via: typeof e?.detected_via === 'string' ? e.detected_via : null, ...parseExpectation(text) };
  if (!text || FAILED.test(text)) return { ...base, claim: 'NO_ANALYSIS' };
  if (presence === 'present') return { ...base, claim: 'VALUE_ON_PAGE' };
  // Only the summary, before the rule-by-rule breakdown, says why the detector thinks the value is missing.
  const summary = text.split('|')[0]!;
  if (RENDERING.test(summary)) return { ...base, claim: 'RENDERING_ISSUE' };
  if (presence === 'absent') return { ...base, claim: OOS.test(summary) && !NOT_OOS.test(summary) ? 'OUT_OF_STOCK' : 'NOT_ON_PAGE' };
  return { ...base, claim: 'UNCLEAR' };
}

const ROLE_TEXT: Record<string, string> = {
  EXCLUDED_BY_RULE: 'a team rule excludes it', OTHER_PRODUCT: 'it belongs to another product', ONLY_IN_IMAGE: 'it exists only inside an image',
  DIFFERENT_ATTRIBUTE: 'it is a different kind of information', NOT_FOUND: 'it is not on the screenshot', ATTRIBUTE_VALUE: 'it is the attribute value',
};
const quote = (s: string | null | undefined, n = 140) => (s ? `"${s.length > n ? `${s.slice(0, n - 1)}…` : s}"` : null);

/** Why a text the detector or the first reading found does not count as the attribute's value. */
export function notAttributeWhy(c: ClaimCheck): string {
  return `${ROLE_TEXT[c.text_role] ?? c.text_role}${c.rule_applied && !/^[A-Z_]+$/.test(c.rule_applied.trim()) ? ` (${c.rule_applied.replace(/\.+$/, '')})` : ''}`;
}

/** Judge the detector's reason against the final decision and what the screenshot showed. */
export function assessReason(r: AiReason, d: { classification: string; rule_id: string }, shot: VisionShotFinding | null | undefined, check: ClaimCheck | null, label: string, dom?: { value: string | null; agrees: boolean } | null): ReasonAssessment {
  const manual = d.classification === 'NEEDS_MANUAL_REVIEW', isTrue = d.classification === 'TRUE_ANOMALY';
  const loaded = !!shot && shot.page_loading_status === 'FULLY_LOADED' && shot.website_error === 'NONE';
  const value = quote(r.claimed_value);
  if (r.claim === 'NO_ANALYSIS') return { status: 'NO_REASON', explanation: 'The detector gave no usable reason (its own screenshot and HTML analysis failed), so the result rests on ' + (/^J\d/.test(d.rule_id) ? 'the screenshot and the page source.' : 'the screenshot evidence alone.') };
  if (r.claim === 'RENDERING_ISSUE') {
    if (!shot) return { status: 'NOT_VERIFIED', explanation: 'The detector reported a page that did not render; the screenshot was not analysed, so this is not verified.' };
    if (loaded && manual) return { status: 'NOT_VERIFIED', explanation: 'The screenshot reading saw a loaded page, so the two disagree.' };
    return loaded ? { status: 'NOT_SUPPORTED', explanation: 'The detector reported a page that did not render, but the screenshot shows a fully loaded page.' }
      : { status: 'SUPPORTED', explanation: 'The detector reported a page that did not render, and the screenshot shows the same.' };
  }
  if (r.claim === 'VALUE_ON_PAGE') {
    const said = `The detector reported that the page shows ${value ?? `a ${label}`}`;
    if (d.rule_id === 'J1_dom_only') return dom?.agrees ? { status: 'SUPPORTED', explanation: `${said}. The screenshot doesn't show it, but the page's JSON-LD has the same value.` } : { status: 'NOT_VERIFIED', explanation: `${said}. The screenshot doesn't show it, and the page's JSON-LD has a different value, ${quote(dom?.value) ?? 'one'}.` };
    if (d.rule_id === 'J6_dom_preferred' && isTrue && dom?.agrees) return { status: 'SUPPORTED', explanation: `${said}, and the page's JSON-LD has the same value.` };
    // Right that a value is there, wrong about which one (Albert-Heijn: "265 Gram" reported, "ca. 235 g" shown).
    const nums = (s: string | null | undefined): string[] => s?.match(/\d+(?:[.,]\d+)?/g) ?? [];
    const said_ = nums(r.claimed_value), shown = nums(shot?.visible_attribute_value);
    if (isTrue && said_.length && shown.length && !said_.some((n) => shown.includes(n))) return { status: 'SUPPORTED', explanation: `${said}. The page does show a ${label} the crawler missed, but it reads ${quote(shot!.visible_attribute_value)}.` };
    if (isTrue) return { status: 'SUPPORTED', explanation: `${said}, and the evidence confirms it.` };
    if (manual) return { status: 'NOT_VERIFIED', explanation: `${said}; the evidence does not confirm or rule this out.` };
    if (d.rule_id === 'NL2_text_not_attribute') return { status: 'NOT_SUPPORTED', explanation: 'The detector counted that text as a missed value; the screenshot and the team rules do not support that.' };
    if (d.rule_id === 'NL13_no_bullet_markers') return { status: 'NOT_SUPPORTED', explanation: 'The detector counted this text as a list of bullet points, but the page has no bullet markers or list items.' };
    if (check?.claimed_text_visible === 'YES' && check.text_role !== 'ATTRIBUTE_VALUE') return { status: 'NOT_SUPPORTED', explanation: `${said}. The text is on the screenshot, but it is not the ${label}: ${notAttributeWhy(check)}.` };
    if (check?.claimed_text_visible === 'NO') return { status: 'NOT_SUPPORTED', explanation: `${said}, but that text is not on the screenshot.` };
    return { status: 'NOT_SUPPORTED', explanation: `${said}, but the screenshot shows no ${label}.` };
  }
  if (r.claim === 'UNCLEAR') return { status: 'NOT_VERIFIED', explanation: 'The detector\'s reason does not say whether the value is on the page, so there is nothing specific to verify.' };
  if (isTrue && d.rule_id === 'J1_dom_only') return { status: 'NOT_SUPPORTED', explanation: `The detector reported that the page has no ${label}. The screenshot doesn't show one either, but the page's JSON-LD has ${quote(dom?.value) ?? 'one'}.` };
  const said = r.claim === 'OUT_OF_STOCK' ? `The detector reported no ${label} because the product is out of stock` : `The detector reported that the page has no ${label}`;
  if (manual) return { status: 'NOT_VERIFIED', explanation: `${said}; the evidence does not confirm or rule this out.` };
  if (isTrue) return { status: 'NOT_SUPPORTED', explanation: `${said}, but the screenshot shows ${quote(shot?.visible_attribute_value) ?? 'one'}.` };
  if (r.claim === 'OUT_OF_STOCK' && !shot?.out_of_stock_shown && shot?.availability_shown !== 'OUT_OF_STOCK') return { status: 'NOT_SUPPORTED', explanation: `${said}. The ${label} is indeed missing, but the screenshot does not show the product as out of stock.` };
  return { status: 'SUPPORTED', explanation: `${said}, and the screenshot confirms it.` };
}

/** One-line description of what the screenshot shows for the attribute (reports, review queue). */
export function screenshotEvidence(o: any): string {
  const c = o?.decision?.comparison;
  if (!c) return '';
  const chk: ClaimCheck | null = o?.reason_check?.check ?? null;
  const shot = o?.screenshots?.vision?.analysed === false ? null : o?.screenshots?.vision?.shots?.find((s: any) => s.role === 'anomaly_date');
  const parts: string[] = [];
  if (!shot || c.screenshot_value_state === 'NOT_ANALYSED') parts.push('Screenshot not analysed');
  else if (shot.website_error && shot.website_error !== 'NONE') parts.push(`Error page (${String(shot.website_error).toLowerCase().replace(/_/g, ' ')})`);
  else if (shot.page_loading_status !== 'FULLY_LOADED') parts.push(`Page not fully loaded (${String(shot.page_loading_status).toLowerCase().replace(/_/g, ' ')})`);
  else if (c.screenshot_value_state === 'DISPLAYED') parts.push(`Shows ${quote(c.screenshot_value) ?? 'the value'}`);
  // UNREADABLE also covers "not visible, but that proves nothing for this attribute"; the model's own state says which.
  else parts.push(`${shot.value_state === 'ABSENT' ? 'Not shown' : 'Not readable'}${shot.absence_evidence ? `: ${String(shot.absence_evidence).replace(/\.+$/, '')}` : ''}`);
  if (chk?.visible_text && chk.visible_text !== c.screenshot_value) parts.push(`Second look: ${quote(chk.visible_text)}, ${chk.text_role === 'ATTRIBUTE_VALUE' ? 'the attribute value' : notAttributeWhy(chk)}`);
  if (chk?.expectation_note) parts.push(`Expected vs shown: ${chk.expectation_note.replace(/\.+$/, '')}`);
  if (chk?.collapsed_section) parts.push(`Closed section: ${quote(chk.collapsed_section)}`);
  if (shot?.out_of_stock_shown && shot.out_of_stock_text && shot.out_of_stock_text !== shot.absence_evidence) parts.push(`Out of stock: ${quote(shot.out_of_stock_text)}`);
  return parts.join('. ');
}

/** The decision's reasoning, followed by the verdict on the detector's reason for null anomalies. */
export function evidenceExplanation(o: any): string { // the note is skipped when the decision already quotes it
  const r = o?.decision?.reason;
  if (!r) return '';
  const a = o?.reason_check?.assessment?.explanation;
  const e = o?.reason_check?.check?.expectation_note;
  return [r, e && !r.includes(e.replace(/\.+$/, '')) ? `Expected vs shown: ${e.replace(/\.*$/, '.')}` : null, a].filter(Boolean).join(' ');
}

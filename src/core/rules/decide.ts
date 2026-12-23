// Deterministic classification (compare-v3). Models only supply observations; the decision is made here.
//
// PRIMARY: compare the value the crawler extracted for the anomaly-date crawl with the value visible on the screenshot of
// that same crawl. Same product, same attribute, same date.
//   matches the screenshot (including a confirmed absence)  → FALSE_ANOMALY
//   visible but not extracted / extracted differently        → TRUE_ANOMALY
//   comparison impossible (no/unreadable/wrong-date screenshot, identity unconfirmed, extracted value unknown) → manual
// History, screenshots A/C, availability and retailer rules are supporting evidence: they change the confidence score and
// the explanation, never the classification of a conclusive comparison.
//
// FALLBACK (price only, when the screenshot could not be analysed at all): the crawler's archived page of the same crawl.
// Those decisions are capped at score 79 (engineer approval, never automatic) and keep the retailer-rule requirement,
// because nothing visual confirms them.
import type { Classification, Confidence, RootCause } from '../types.js';
import { isAbsent, normalizePrice, type NormalizedPrice } from '../normalize/price.js';
import type { HistoryStats } from '../history.js';
import type { ValueState, VisionResult, VisionShotFinding } from '../../integrations/vision.js';
import type { AvailabilityAssessment } from '../evidence/availability.js';
import type { PageEvidence } from '../evidence/page.js';
import { findRetailerRule, RETAILER_RULES, type EvidenceKind, type RetailerRule } from '../config/rules.js';
import { scoreComparison, scoreEvidence, type EvidenceScore } from '../confidence.js';
import { attributeSpec, compareValues, normalizeValue, rawEqual, type AttrKind, type NormValue } from '../compare/values.js';
import type { DomEvidence } from '../evidence/dom.js';
import { LOADING_WORDS, notAttributeWhy, type AiReason } from '../evidence/aiReason.js';
import type { ClaimCheck } from '../../integrations/vision.js';
import type { JsonLdEvidence } from '../evidence/jsonld.js';
import { applyJsonLd } from './jsonld.js';

export type ExtractedSource = 'dbx_same_crawl' | 'docs_same_crawl' | 'hub_evidence' | 'issue_type' | 'provided' | 'unknown';

export interface DecisionInput {
  retailer?: string;
  attribute?: string;                     // default extract.price
  anomaly?: { id?: string | null; productNo?: string | null; ts?: string | null };
  extractedAtDetection: unknown;          // value the crawler stored for the ANOMALY-DATE crawl (undefined = unknown)
  extractedSource?: ExtractedSource;
  extractedTs?: string | null;
  /** The anomaly-date screenshot. dateMatches=false means the only screenshot found is from another day. */
  screenshot?: { url: string | null; ts: string | null; dateMatches: boolean | null } | null;
  extractedLatest?: unknown;
  productIdentity: 'MATCH' | 'MISMATCH' | 'UNCERTAIN';
  identityVisionConfirmed?: boolean;
  identityBasis?: string[];
  history: HistoryStats | null;
  vision: VisionResult | null;
  availability?: AvailabilityAssessment | null;
  page?: PageEvidence | null;             // archived page of the anomaly-date crawl
  detector?: { presence?: string | null; detected_via?: string | null } | null;
  rules?: RetailerRule[];
  currency?: string | null;
  decimal?: ',' | '.' | null;   // retailer's decimal separator, when known
  /** Archived HTML of the anomaly-date crawl, checked for DOM-only attributes (GTIN, description in a collapsed section…). */
  dom?: DomEvidence | null;
  /** Null anomalies only: the detector's reason and the second look it triggered. Absent for non-null anomalies. */
  nullCase?: { reason: AiReason; check: ClaimCheck | null; claimedInSource: boolean | null; structuredValue: string | null; listMarkup?: 'LIST' | 'MARKED' | 'PARAGRAPH' | 'LINES' | null; blankTail?: number | null } | null;
  /** Product JSON-LD in the archived page of the same crawl. Absent or unusable: the screenshot rules decide alone. */
  jsonld?: JsonLdEvidence | null;
  /** Full-page attributes: whether the screenshot tiles the model saw reach the bottom of the page. */
  screenshotCoverage?: 'full' | 'partial' | null;
  /** Main (hero) price of the same crawl, used to spot a unit price misread as the main price. */
  heroPrice?: unknown;
}

/**
 * Unit price: reasons to distrust a screenshot reading that disagrees with the crawler. The model sometimes reports the
 * main price as the unit price ("£20.25/l" next to "(£20,250.00 / l)"), or drops a thousands separator.
 */
export function unitPriceMisread(ex: NormValue, sv: NormValue, heroPrice: unknown, confusers: string[], cur: string | null, dec: ',' | '.' | null): string | null {
  if (ex.state !== 'VALUE' || sv.state !== 'VALUE' || typeof ex.value !== 'number' || typeof sv.value !== 'number' || sv.value <= 0) return null;
  const s = sv.value, e = ex.value;
  const hero = heroPrice == null ? null : normalizePrice(heroPrice, cur, dec);
  if (hero?.kind === 'value' && Math.abs(hero.amount! - s) < 0.005) return `the unit price read on the screenshot (${s}) is the same amount as the main price, so the model probably read the main price`;
  const amounts = confusers.map((c) => normalizePrice(c, cur, dec)).filter((p) => p.kind === 'value').map((p) => p.amount!);
  if (amounts.some((a) => Math.abs(a - s) < 0.005)) return `the unit price read on the screenshot (${s}) equals another price the model listed as confusable on the page`;
  const r = e / s;
  if (Math.abs(r - 1000) <= 1000 * 0.002 || Math.abs(r - 0.001) <= 0.001 * 0.002) return `the extracted and screenshot unit prices differ by exactly ×1000, a typical thousands-separator misreading`;
  return null;
}
/** @deprecated name kept for older call sites */
export type PriceDecisionInput = DecisionInput;

export type OpenQuestion = 'IDENTITY_UNCONFIRMED' | 'ATTRIBUTE_VISIBILITY_UNKNOWN' | 'AVAILABILITY_UNKNOWN' | 'PAGE_STATE_UNKNOWN' | 'RETAILER_RULE_MISSING' | 'PAGE_NOT_LOADED';

export type ComparisonResult = 'MATCH' | 'MISMATCH' | 'MISSING_IN_EXTRACTION' | 'EXTRACTED_BUT_NOT_DISPLAYED' | 'BOTH_ABSENT' | 'NOT_COMPARABLE';

/** The structured record the brief asks for, one per investigated sample. */
export interface ComparisonRecord {
  anomaly_id: string | null;
  product_no: string | null;
  attribute: string;
  attribute_kind: AttrKind | null;
  anomaly_timestamp: string | null;
  extracted_value: unknown;
  extracted_source: ExtractedSource;
  extracted_ts: string | null;
  screenshot_url: string | null;
  screenshot_ts: string | null;
  screenshot_date_matches: boolean | null;
  screenshot_value: string | null;
  screenshot_value_state: ValueState | 'NOT_ANALYSED';
  screenshot_absence_evidence: string | null;
  screenshot_valid: boolean;      // exists, same date, loaded, no error page
  screenshot_readable: boolean;   // the attribute could be read (DISPLAYED or ABSENT)
  identity_match: 'MATCH' | 'MISMATCH' | 'UNCERTAIN';
  identity_on_screenshot: boolean;
  normalized_extracted: string;
  normalized_screenshot: string;
  result: ComparisonResult;
  final_classification: 'TRUE_ANOMALY' | 'FALSE_ANOMALY' | 'MANUAL_REVIEW';
  explanation: string;
}

export interface Decision {
  classification: Classification;
  root_cause: RootCause;
  root_cause_detail: string | null;
  confidence: Confidence;
  confidence_score: number;
  score: EvidenceScore;
  eligibility: 'AUTO' | 'APPROVAL' | 'NONE';
  rule_id: string;
  retailer_rule: { id: string; version: number; basis: string } | null;
  evidence_path: 'VISION' | 'ARCHIVE' | 'NONE';
  reason: string;
  supporting_evidence: string[];
  contradictory_evidence: string[];
  missing_evidence: string[];
  open_questions: OpenQuestion[];
  recommended_action: string;
  retry_recommended: boolean;
  evidence_completeness: Record<string, boolean>;
  proposed?: { classification: Classification; root_cause: RootCause; reason: string } | null;
  availability?: AvailabilityAssessment | null;
  comparison: ComparisonRecord;
}

const shotOf = (v: VisionResult | null, role: VisionShotFinding['role']) => v?.shots.find((s) => s.role === role && s.available);

/** value_state from the model; older outputs only have attribute_visibility. */
export function valueStateOf(s: VisionShotFinding | undefined, kind: AttrKind | null): ValueState | 'NOT_ANALYSED' {
  if (!s) return 'NOT_ANALYSED';
  if (kind === 'availability') return s.availability_shown && s.availability_shown !== 'UNKNOWN' ? 'DISPLAYED' : s.out_of_stock_shown ? 'DISPLAYED' : 'UNREADABLE';
  if (s.value_state) return s.value_state;
  return s.attribute_visibility === 'VISIBLE' ? 'DISPLAYED' : s.attribute_visibility === 'NOT_VISIBLE' ? 'ABSENT' : 'UNREADABLE';
}

const show = (v: unknown) => (v === undefined ? 'unknown' : JSON.stringify(v));

/** Screenshot rules first, then the JSON-LD rules, which return the same decision when they have nothing to add. */
export function decide(inp: DecisionInput): Decision {
  const base = decideFromScreenshot(inp);
  return inp.jsonld ? applyJsonLd(base, inp) : base;
}

function decideFromScreenshot(inp: DecisionInput): Decision {
  const attribute = inp.attribute ?? 'extract.price';
  const spec = attributeSpec(attribute);
  const kind = spec?.kind ?? null;
  const cur = inp.currency ?? null, dec = inp.decimal ?? null;
  // A placeholder result (mock provider) is not a reading: treat the screenshot as not analysed.
  const analysed = !!inp.vision && inp.vision.analysed !== false;
  const S = analysed ? shotOf(inp.vision, 'anomaly_date') : undefined;
  const A = analysed ? shotOf(inp.vision, 'A_previous_success') : undefined, C = analysed ? shotOf(inp.vision, 'C_latest') : undefined;
  const rawState = valueStateOf(S, kind);
  // Absence on the screenshot is evidence only for attributes that are always rendered where the model looks.
  // Exceptions: text that exists only inside an image (team rule: not extractable), and yes/no readings of a fully covered page.
  // ...unless the extracted text is plainly in the page DOM: then "image only" contradicts the page source (alt text? hidden text?).
  const domHasText = (inp.dom?.text_containment ?? 0) >= 0.8;
  const imageOnly = rawState === 'ABSENT' && /only in an image/i.test(S?.absence_evidence ?? '') && !domHasText;
  const imageOnlyContradicted = rawState === 'ABSENT' && /only in an image/i.test(S?.absence_evidence ?? '') && domHasText;
  const flagNo = kind === 'flag' && rawState === 'DISPLAYED' && normalizeValue('flag', S?.visible_attribute_value).value === false;
  const absenceUntrusted = (rawState === 'ABSENT' && !spec?.absenceIsEvidence && !imageOnly)
    || (flagNo && spec?.region === 'full' && inp.screenshotCoverage !== 'full');
  const state: ValueState | 'NOT_ANALYSED' = absenceUntrusted ? 'UNREADABLE' : rawState;
  const visionConclusive = inp.vision?.verdict === 'CONCLUSIVE' && !!S && (state === 'DISPLAYED' || state === 'ABSENT');
  const extractedSource: ExtractedSource = inp.extractedAtDetection === undefined ? 'unknown' : inp.extractedSource ?? 'provided';
  const screenshotValueRaw = kind === 'availability' ? (S?.availability_shown && S.availability_shown !== 'UNKNOWN' ? S.availability_shown : S?.out_of_stock_shown ? 'OUT_OF_STOCK' : null) : S?.visible_attribute_value ?? null;
  const ex: NormValue | null = kind ? normalizeValue(kind, inp.extractedAtDetection, { currency: cur, decimal: dec, side: 'extracted', retailer: inp.retailer }) : null;
  const sv: NormValue | null = kind && state === 'DISPLAYED' ? normalizeValue(kind, screenshotValueRaw, { currency: cur, decimal: dec, side: 'screenshot', retailer: inp.retailer }) : null;
  const identityOnShot = S?.product_identity === 'MATCH' || (inp.identityVisionConfirmed ?? false);
  const loaded = !!S && S.page_loading_status === 'FULLY_LOADED' && S.website_error === 'NONE' && !S.overlay_hides_attribute;
  const sameDate = !!inp.screenshot?.url && inp.screenshot.dateMatches !== false;
  const av = inp.availability ?? null;
  const sup: string[] = [], con: string[] = [], missing: string[] = [], context: string[] = [], questions = new Set<OpenQuestion>();

  const record = (result: ComparisonResult, final: ComparisonRecord['final_classification'], explanation: string): ComparisonRecord => ({
    anomaly_id: inp.anomaly?.id ?? null, product_no: inp.anomaly?.productNo ?? null, attribute, attribute_kind: kind,
    anomaly_timestamp: inp.anomaly?.ts ?? null,
    extracted_value: inp.extractedAtDetection === undefined ? null : inp.extractedAtDetection, extracted_source: extractedSource, extracted_ts: inp.extractedTs ?? null,
    screenshot_url: inp.screenshot?.url ?? null, screenshot_ts: inp.screenshot?.ts ?? null, screenshot_date_matches: inp.screenshot?.url ? inp.screenshot.dateMatches : null,
    screenshot_value: screenshotValueRaw, screenshot_value_state: state, screenshot_absence_evidence: S?.absence_evidence ?? (S?.out_of_stock_shown ? S.out_of_stock_text : null) ?? null,
    screenshot_valid: sameDate && loaded, screenshot_readable: state === 'DISPLAYED' || state === 'ABSENT',
    identity_match: inp.productIdentity === 'MISMATCH' || S?.product_identity === 'MISMATCH' ? 'MISMATCH' : inp.productIdentity === 'MATCH' || S?.product_identity === 'MATCH' ? 'MATCH' : 'UNCERTAIN',
    identity_on_screenshot: identityOnShot,
    normalized_extracted: ex?.display ?? (inp.extractedAtDetection === undefined ? 'unknown' : String(inp.extractedAtDetection)),
    normalized_screenshot: sv?.display ?? (state === 'ABSENT' ? 'absent' : state === 'NOT_ANALYSED' ? 'not analysed' : state === 'UNREADABLE' ? 'unreadable' : 'unknown'),
    result, final_classification: final, explanation,
  });

  const completeness = {
    anomaly_date_screenshot: sameDate,
    screenshot_analysed: !!S,
    screenshot_readable: state === 'DISPLAYED' || state === 'ABSENT',
    extracted_value_same_date: extractedSource !== 'unknown',
    product_identity: inp.productIdentity === 'MATCH' || S?.product_identity === 'MATCH',
    identity_on_screenshot: identityOnShot,
    history: !!inp.history && inp.history.baseline_reliability !== 'NO_DATA',
    archived_page: inp.page?.page_state === 'OK',
    availability: !!av && av.state !== 'UNKNOWN',
  };

  // ---------- Supporting context (never decides) ----------
  // The history agent tracks price and availability; its numbers are not context for other attributes.
  const priceHistory = kind === 'price' || kind === 'availability';
  if (priceHistory) for (const n of inp.history?.notes ?? []) context.push(`history: ${n}`);
  if (inp.identityBasis?.length) sup.push(`identity: ${inp.identityBasis.join('; ')}`);

  // ---------- Vision path ----------
  const vOut = (classification: Classification, root_cause: RootCause, rule_id: string, result: ComparisonResult, reason: string, recommended_action: string, o: { retry?: boolean; detail?: string | null; reading?: 'DISPLAYED' | 'ABSENT_EXPLAINED' | 'ABSENT_UNEXPLAINED' | 'NONE'; supporting?: string[]; rule?: RetailerRule | null; cap?: number; path?: Decision['evidence_path'] } = {}): Decision => {
    const decided = classification !== 'NEEDS_MANUAL_REVIEW';
    let score = scoreComparison({
      identity: completeness.product_identity ? 'MATCH' : inp.productIdentity, identityOnScreenshot: identityOnShot, screenshotSameDate: sameDate, loaded,
      reading: o.reading ?? (decided ? 'DISPLAYED' : 'NONE'), extractedSource, supporting: o.supporting ?? [], contradictions: con.length,
    });
    if (o.cap !== undefined && score.score > o.cap) score = { ...score, score: o.cap, capped_at: o.cap };
    const sameCrawlValue = extractedSource === 'dbx_same_crawl' || extractedSource === 'docs_same_crawl' || extractedSource === 'provided';
    // Null anomalies always need an engineer until the team has validated them.
    const critical = !inp.nullCase && identityOnShot && sameDate && loaded && con.length === 0 && sameCrawlValue;
    const eligibility: Decision['eligibility'] = !decided ? 'NONE' : score.score >= 80 && critical && o.cap === undefined ? 'AUTO' : 'APPROVAL';
    if (decided && eligibility === 'APPROVAL') missing.push(...[!!inp.nullCase && 'null anomalies need engineer approval until validated', !identityOnShot && 'identity not confirmed on the screenshot', !sameCrawlValue && `extracted value from ${extractedSource.replace(/_/g, ' ')}, not the same-crawl record`, con.length && 'same-crawl facts disagree with the screenshot', score.score < 80 && `score ${score.score} < 80`].filter(Boolean) as string[]);
    const final = classification === 'NEEDS_MANUAL_REVIEW' ? 'MANUAL_REVIEW' : classification;
    return {
      classification, root_cause, root_cause_detail: o.detail ?? null, rule_id, reason, recommended_action, retry_recommended: !!o.retry,
      confidence: !decided ? 'LOW' : score.score >= 80 ? 'HIGH' : score.score >= 60 ? 'MEDIUM' : 'LOW',
      confidence_score: decided ? score.score : Math.min(score.score, 59), score, eligibility,
      retailer_rule: o.rule ? { id: o.rule.id, version: o.rule.version, basis: o.rule.basis } : null,
      evidence_path: o.path ?? (S ? 'VISION' : 'NONE'), supporting_evidence: [...sup, ...context], contradictory_evidence: con, missing_evidence: missing,
      open_questions: decided ? [] : [...questions], evidence_completeness: completeness, proposed: null, availability: av,
      comparison: record(result, final, reason),
    };
  };

  // ---------- DOM path: the archived HTML of the same crawl, for values the screenshot can't settle ----------
  // Capped at 79 (engineer approval): the server's HTML is not what was rendered.
  const domPath = (why: string): Decision => {
    const d = inp.dom;
    const label = spec!.label;
    const manual = (rule: string, reason: string, action = 'Check the page source of the anomaly-date crawl manually.') => {
      questions.add('ATTRIBUTE_VISIBILITY_UNKNOWN');
      missing.push(why);
      if (d) context.push(`archived page: ${d.note}`);
      return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', rule, 'NOT_COMPARABLE', reason, action);
    };
    if (!completeness.product_identity) { questions.add('IDENTITY_UNCONFIRMED'); missing.push('product identity not established'); return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S1_identity_unconfirmed', 'NOT_COMPARABLE', 'Product identity could not be confirmed, so the page may show another product.', 'Confirm the product manually.'); }
    if (extractedSource === 'unknown' || !ex) return manual('S5_extracted_unknown', 'The crawler\'s value for the anomaly-date crawl is not available, so there is nothing to compare.', 'Check the crawl record.');
    if (imageOnlyContradicted) return manual('D6_image_vs_dom_conflict', `The screenshot shows the ${label} section only as an image, but the extracted text is in the page DOM of the same crawl (possibly alt text or hidden text). The two sources disagree.`, 'Check whether the text is rendered on the page or only inside the image.');
    if (!d) return manual('D0_dom_not_checked', `${why[0]!.toUpperCase()}${why.slice(1)}, and the archived page of the crawl was not checked.`);
    if (!d.page_ok) return manual('D0_dom_unavailable', `${why[0]!.toUpperCase()}${why.slice(1)}, and the archived page can't be used (${d.note}).`);
    const domOpts = { cap: 79, path: 'ARCHIVE' as const, reading: 'DISPLAYED' as const };
    const exS = `extracted ${show(inp.extractedAtDetection)}`;
    if (kind === 'identifier' || kind === 'variants') {
      if (ex.state === 'VALUE' && d.extracted_found && d.extracted_missing) {
        if (!d.extracted_missing.length && d.extracted_found.length) {
          sup.push(`${exS} occurs in the archived HTML of the same crawl${d.structured_ids.length ? ` (structured data ids: ${d.structured_ids.slice(0, 3).join(' ')})` : ''}`);
          return vOut('FALSE_ANOMALY', 'EXTRACTION_CORRECT', 'D1_value_in_dom', 'MATCH', `The ${label} is not shown on the screenshot, but the crawler's value ${show(inp.extractedAtDetection)} is in the page source of the same crawl (for example JSON-LD structured data). The extraction is correct.`, 'Mark as false positive (approval: page source, not the rendered page).', { ...domOpts, supporting: ['team rule: a value present in the page DOM/JSON-LD but not visible on the screenshot is a valid extraction'] });
        }
        const exIds = new Set((ex.value as string[] | null) ?? []);
        if (!d.extracted_found.length && kind === 'identifier' && d.structured_ids.length && !d.structured_ids.some((x) => exIds.has(x))) {
          sup.push(`${exS} is not in the page source; its structured data has ${d.structured_ids.slice(0, 3).join(' ')}`);
          return vOut('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'D2_dom_value_differs', 'MISMATCH', `The page source of the same crawl lists the ${label} as ${d.structured_ids.slice(0, 3).join(' ')}, but the crawler stored ${show(inp.extractedAtDetection)}, which does not occur on the page.`, 'Fix the selector to read the hero product\'s identifier.', domOpts);
        }
        return manual('D4_dom_inconclusive', `${d.extracted_found.length} of ${d.extracted_found.length + d.extracted_missing.length} extracted value(s) occur in the page source; that does not settle the ${label}.`);
      }
      if (ex.state === 'ABSENT' && kind === 'identifier') {
        if (d.structured_ids.length) {
          sup.push(`the crawler stored no ${label}; the page source has ${d.structured_ids.slice(0, 3).join(' ')}`);
          return vOut('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'D3_dom_has_value', 'MISSING_IN_EXTRACTION', `The crawler stored no ${label}, but the page source of the same crawl has one (${d.structured_ids.slice(0, 3).join(' ')}). Extraction missed it.`, 'Read the identifier from the structured data.', domOpts);
        }
        sup.push(`neither the screenshot nor the page source (structured data, labelled GTIN/EAN/UPC) has a ${label}`);
        return vOut('FALSE_ANOMALY', 'LEGITIMATE_WEBSITE_STATE_CHANGE', 'D5_absent_in_dom', 'BOTH_ABSENT', `The crawler stored no ${label}, and neither the screenshot nor the page source of the same crawl has one. The extraction reflects the page.`, 'Mark as false positive (approval: page source, not the rendered page).', { ...domOpts, detail: 'VALUE_NOT_DISPLAYED' });
      }
      return manual('D4_dom_inconclusive', `The page source does not settle the ${label}.`);
    }
    if (kind === 'unit_price') {
      if (ex.state === 'VALUE' && d.extracted_found?.length) {
        sup.push(`${exS} occurs in the archived page of the same crawl`);
        return vOut('FALSE_ANOMALY', 'EXTRACTION_CORRECT', 'D1_value_in_dom', 'MATCH', `${why[0]!.toUpperCase()}${why.slice(1)}. The crawler's value ${show(inp.extractedAtDetection)} is the unit price in the page of the same crawl, so the extraction reflects what the retailer displays (even if the retailer's number itself looks wrong).`, 'Mark as false positive (approval: page source, not the rendered page).', domOpts);
      }
      if (ex.state === 'VALUE' && d.extracted_missing?.length && d.unit_prices?.length) {
        sup.push(`${exS} is not in the archived page; its unit prices: ${d.unit_prices.slice(0, 3).join('; ')}`);
        return vOut('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'D2_dom_value_differs', 'MISMATCH', `The page of the same crawl shows the unit price as ${d.unit_prices.slice(0, 3).join('; ')}, but the crawler stored ${show(inp.extractedAtDetection)}, which does not occur on the page.`, 'Fix the selector to read the hero product\'s unit price.', domOpts);
      }
      return manual('D4_dom_inconclusive', `${why[0]!.toUpperCase()}${why.slice(1)}, and the archived page doesn't settle the unit price (${d.note}).`, 'Read the unit price on the screenshot manually.');
    }
    // Text-like values (description, ingredients, brand, net quantity…)
    if (ex.state === 'VALUE' && d.text_containment !== null) {
      if (d.text_containment >= 0.8) {
        sup.push(`${Math.round(d.text_containment * 100)}% of the extracted ${label} occurs in the page DOM of the same crawl`);
        return vOut('FALSE_ANOMALY', 'EXTRACTION_CORRECT', 'D1_value_in_dom', 'MATCH', `The ${label} is not visible on the screenshot (for example a collapsed section or below the captured area), but the extracted text is present in the page DOM of the same crawl. The extraction is correct.`, 'Mark as false positive (approval: page source, not the rendered page).', { ...domOpts, supporting: ['team rule: content present in the DOM (collapsed accordion, repeated content) but not visible on the screenshot is a valid extraction'] });
      }
      return manual('D4_dom_inconclusive', `Only ${Math.round(d.text_containment * 100)}% of the extracted ${label} occurs in the archived page; the page may render it client-side, so this is not proof either way.`);
    }
    return manual('D4_dom_inconclusive', `The crawler stored no ${label}, and the screenshot can't show whether the page has one.`);
  };

  // ---------- Null anomalies (NL rules) ----------
  // The crawler stored nothing. Being null proves nothing: the screenshot has to show a value (true) or show there is none
  // (false). The detector's reason only says what to verify. Everything decided here is capped at 79 (engineer approval).
  const nullRules = (n: NonNullable<DecisionInput['nullCase']>): Decision | null => {
    const label = spec!.label, chk = n.check, claims = n.reason.claim === 'VALUE_ON_PAGE';
    const stored = `The crawler stored no ${label} (${show(inp.extractedAtDetection)})`;
    const manual = (rule: string, reason: string, action: string) => { missing.push(reason); return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', rule, 'NOT_COMPARABLE', reason, action); };
    const falseA = (rule: string, reason: string, supporting: string[]) => { sup.push(...supporting); return vOut('FALSE_ANOMALY', 'LEGITIMATE_WEBSITE_STATE_CHANGE', rule, 'BOTH_ABSENT', reason, 'Mark as false positive. No crawler change needed.', { cap: 79, reading: 'ABSENT_EXPLAINED', supporting, detail: 'VALUE_NOT_DISPLAYED' }); };
    const trueA = (rule: string, reason: string, supporting: string[]) => { sup.push(...supporting); return vOut('TRUE_ANOMALY', 'EXTRACTION_FAILURE', rule, 'MISSING_IN_EXTRACTION', reason, 'Check the selector for this attribute against the page structure.', { cap: 79, reading: 'DISPLAYED', supporting }); };

    if (kind === 'flag') {
      // "NO" on the page and null in the crawler both mean "not there".
      if (!flagNo || absenceUntrusted) return null;
      return falseA('NL1_flag_not_shown', `${stored}, and the anomaly-date screenshot shows none. A null and a "no" mean the same here, so nothing was missed.`, [`no ${label} on the fully loaded page`]);
    }
    if (kind === 'availability' || kind === 'variants' || kind === null) return null;
    if ((kind === 'rating' || kind === 'count') && rawState === 'DISPLAYED' && sv?.state === 'VALUE' && sv.value === 0)
      return falseA('NL11_no_reviews_yet', `${stored}, and the anomaly-date screenshot shows ${show(screenshotValueRaw)}: the product has no reviews yet, so there is no ${label} to extract.`, [`the page shows ${show(screenshotValueRaw)} reviews`]);
    const notAttribute = !!chk && ['EXCLUDED_BY_RULE', 'OTHER_PRODUCT', 'ONLY_IN_IMAGE', 'DIFFERENT_ATTRIBUTE'].includes(chk.text_role);

    // Team rule (2026-12-22): bullet points need a bullet marker. One plain paragraph is not bullet points, whatever the detector says.
    if (n.listMarkup === 'PARAGRAPH')
      return falseA('NL13_no_bullet_markers', `${stored}. The page shows ${show(screenshotValueRaw ?? n.reason.claimed_value)}, but as one plain paragraph with no bullet markers or list items, so these are not ${label}. Leaving it empty is correct.`, ['page source: one text paragraph, no bullet characters and no list items']);

    if (rawState === 'DISPLAYED') {
      if (!chk || sv?.state !== 'VALUE' || (kind === 'price' && sv.value === 0)) return null;
      const same = (raw: string | null) => { if (!raw) return false; const v = normalizeValue(kind, raw, { currency: cur, decimal: dec, side: 'screenshot', retailer: inp.retailer }); return rawEqual(raw, screenshotValueRaw) || compareValues(kind, v, sv) === 'MATCH'; };
      // The detector read the same text and rejected it: a question of what the attribute means, not of what is on the page.
      if (n.reason.claim === 'NOT_ON_PAGE' && !notAttribute && same(n.reason.claimed_value)) return manual('NL12_meaning_disputed', `The page shows ${show(screenshotValueRaw)}. The screenshot reading takes it as the ${label}; the detector saw the same text and rejected it. Whether it counts is a question about the attribute's definition.`, `Decide whether ${show(screenshotValueRaw)} counts as the ${label} for this product; consider a team rule.`);
      if (chk.text_role === 'ATTRIBUTE_VALUE' && chk.meets_expectation === 'NO') return manual('NL12_meaning_disputed', `The page shows ${show(screenshotValueRaw)}, but not in the place or format the detector's rules expect${chk.expectation_note ? ` (${chk.expectation_note.replace(/\.+$/, '')})` : ''}. Whether it counts as the ${label} is a definition question.`, `Decide whether ${show(screenshotValueRaw)} counts as the ${label}; consider a team rule.`);
      if (chk.text_role === 'ATTRIBUTE_VALUE' || (n.reason.claim !== 'NOT_ON_PAGE' && chk.meets_expectation !== 'NO' && same(chk.value_elsewhere))) { sup.push('a second look at the screenshot confirmed the value'); return null; }
      // The first reading saw a value and the second rejected it: that is doubt, unless the detector also found no value.
      if (notAttribute && n.reason.claim === 'NOT_ON_PAGE') return falseA('NL2_text_not_attribute', `${stored}. The screenshot shows ${show(screenshotValueRaw)}, but it is not the product's ${label}: ${notAttributeWhy(chk)}. Leaving it empty is correct.`, [`second look: ${chk.explanation}`]);
      return manual('NL6_readings_disagree', `The first reading of the screenshot found the ${label} ${show(screenshotValueRaw)}, but a second look ${notAttribute ? `rejected it: ${notAttributeWhy(chk)}` : 'did not confirm it'}.`, `Check on the screenshot whether ${show(screenshotValueRaw)} is the ${label}.`);
    }

    // From here the first reading found no value (or couldn't tell). A page still loading proves nothing, even when the model
    // marked it as loaded; the same goes when the detector saw a page that hadn't rendered.
    if (spec!.region === 'full' && (n.blankTail ?? 0) >= 0.35 && !claims)
      return manual('NL9_page_not_fully_seen', `No ${label} is visible, but ${Math.round(n.blankTail! * 100)}% of the screenshot is blank below the last content, so the page probably didn't finish rendering and its absence isn't proven.`, 'Re-crawl, or check the live page.');
    if (LOADING_WORDS.test(S!.absence_evidence ?? '') || (n.reason.claim === 'RENDERING_ISSUE' && !S!.out_of_stock_shown))
      return manual('NL9_page_not_fully_seen', `No ${label} is visible, but ${n.reason.claim === 'RENDERING_ISSUE' ? 'the detector reported that this page did not render properly' : `the page looks unfinished (${S!.absence_evidence!.replace(/\.+$/, '')})`}, so its absence isn't proven.`, 'Re-crawl, or check the live page.');
    const claimed = show(n.reason.claimed_value ?? 'a value');
    if (claims && !chk) { con.push(`the detector reported ${claimed} on the page and no second look was possible`); return null; }
    // The detector's text sits in the page source, under a section that is closed on the screenshot: extractable, so it was missed.
    if (claims && chk && n.claimedInSource && chk.collapsed_section && state !== 'ABSENT' && kind !== 'short_text')
      return trueA('NL4_value_in_closed_section', `The page source of the same crawl contains the ${label} ${claimed}, and the screenshot shows the closed section "${chk.collapsed_section}" that would hold it, but the crawler stored no value. Text in a closed section can be extracted, so it was missed.`, [`closed section "${chk.collapsed_section}" on the screenshot`, 'team rule: content in the page source is extractable even when a section is closed']);
    if (claims && chk) {
      if (chk.claimed_text_visible === 'YES' && chk.text_role === 'ATTRIBUTE_VALUE') {
        if (rawState === 'UNREADABLE' && chk.meets_expectation !== 'NO') return trueA('NL3_claim_confirmed', `The screenshot shows the ${label} ${show(chk.visible_text ?? n.reason.claimed_value)}, but the crawler stored no value (${show(inp.extractedAtDetection)}). The first reading couldn't tell; the second look${n.claimedInSource ? ' and the page source' : ''} confirmed it.`, [`second look: ${chk.explanation}`]);
        // The product's own structured data names the same value: an independent source that settles it.
        if (n.claimedInSource && n.structuredValue && chk.meets_expectation !== 'NO' && compareValues(kind, normalizeValue(kind, n.structuredValue, { retailer: inp.retailer }), normalizeValue(kind, chk.visible_text ?? n.reason.claimed_value, { retailer: inp.retailer })) === 'MATCH')
          return trueA('NL3_claim_confirmed', `The page shows the ${label} ${show(chk.visible_text ?? n.reason.claimed_value)}, but the crawler stored no value (${show(inp.extractedAtDetection)}). The first reading missed it; the second look, the detector and the page's structured data all agree.`, [`second look: ${chk.explanation}`, `structured data: ${show(n.structuredValue.slice(0, 80))}`]);
        return manual('NL6_readings_disagree', `The first reading found no ${label} on the screenshot; a second look found ${show(chk.visible_text)}. The two disagree${n.claimedInSource ? ', and the text being in the page source does not say what it is' : ''}.`, `Check on the screenshot whether ${show(chk.visible_text)} is the ${label}.`);
      }
      if (chk.claimed_text_visible === 'YES' && notAttribute) return falseA('NL2_text_not_attribute', `${stored}. The page shows ${show(chk.visible_text ?? n.reason.claimed_value)}, but it is not the product's ${label}: ${notAttributeWhy(chk)}. Leaving it empty is correct.`, [`second look: ${chk.explanation}`]);
      if (chk.claimed_text_visible === 'UNREADABLE') return manual('NL6_readings_disagree', `The detector reported ${claimed}, but the screenshot is not clear enough to confirm or rule it out.`, 'Read the screenshot manually.');
      if (n.claimedInSource) {
        if (chk.collapsed_section) return trueA('NL4_value_in_closed_section', `The page source of the same crawl contains the ${label} ${claimed}, and the screenshot shows the closed section "${chk.collapsed_section}" that would hold it, but the crawler stored no value. Text in a closed section can be extracted, so it was missed.`, [`closed section "${chk.collapsed_section}" on the screenshot`, 'team rule: content in the page source is extractable even when a section is closed']);
        if (state !== 'ABSENT') return manual('NL5_only_in_source', `The text ${claimed} is in the page source but not on the screenshot, so it isn't clear whether the page shows it as the ${label}.`, 'Open the archived page and check where the text sits.');
        con.push(`${claimed} is in the page source but not displayed`);
      } else if (chk.claimed_text_visible === 'NO') con.push(`the detector reported ${claimed}, which is not on the screenshot`);
    }
    // An absence the screenshot already explains (out of stock, "No reviews yet", image only): the normal rule decides.
    if (state === 'ABSENT' && (S!.absence_evidence || S!.out_of_stock_shown)) return null;
    // Team policy (2026-12-22): a fully loaded page without the attribute is a false anomaly, price included; manual review is only
    // for pages that didn't load and real doubt. Identifiers are settled by the page source.
    if (!chk || kind === 'identifier') return null;
    // Text is there, but not in the form the detector's rules require, and nobody read it as a value: nothing was missed.
    if (chk.meets_expectation === 'NO' && n.reason.claim === 'NOT_ON_PAGE' && rawState === 'ABSENT' && (chk.value_elsewhere || chk.visible_text) && chk.page_complete && !chk.collapsed_section)
      return falseA('NL2_text_not_attribute', `${stored}. The page shows ${show(chk.value_elsewhere ?? chk.visible_text)}, but it doesn't meet what a valid ${label} needs${chk.expectation_note ? ` (${chk.expectation_note.replace(/\.+$/, '')})` : ''}. Leaving it empty is correct.`, [`second look: ${chk.explanation}`]);
    if (chk.value_elsewhere) return manual('NL6_readings_disagree', `The first reading found no ${label}; a second look found ${show(chk.value_elsewhere)}. The two disagree.`, `Check on the screenshot whether ${show(chk.value_elsewhere)} is the ${label}.`);
    const closed = chk.collapsed_section ?? (/collaps|accordion|closed (section|tab)/i.test(S!.absence_evidence ?? '') ? 'unnamed section' : null);
    if (closed) return manual('NL7_section_closed', `The screenshot shows no ${label}, but the section that would hold it ("${closed}") is closed, so the value may be inside it.`, `Open "${closed}" on the live or archived page and check for the ${label}.`);
    if (n.structuredValue) return manual('NL8_value_in_structured_data', `The screenshot shows no ${label}, but the page's structured data has ${show(n.structuredValue.slice(0, 120))}. Whether that should be extracted is a team decision.`, 'Decide whether structured data counts for this retailer and attribute.');
    if (rawState !== 'ABSENT') return manual('S4_unreadable', `The ${label} could not be read on the anomaly-date screenshot, and a second look didn't settle it.`, 'Read the screenshot manually.');
    if (!chk.page_complete || (spec!.region === 'full' && inp.screenshotCoverage !== 'full')) return manual('NL9_page_not_fully_seen', `No ${label} was found, but ${chk.page_complete ? 'the page is longer than the part that was checked' : 'parts of the page are blank or still loading'}, so its absence isn't proven.`, 'Check the rest of the page manually.');
    return falseA('NL10_absent_on_page', `${stored}, and two readings of the ${spec!.region === 'full' ? 'whole page' : 'product area'} found none${S!.absence_evidence ? ` (${S!.absence_evidence.replace(/\.+$/, '')})` : ''}, with no closed section that could hold it. This page doesn't provide the ${label}, so nothing was missed.`, [`second look: ${chk.explanation}`]);
  };

  // 1. Product identity: a mismatch on docs_json or on the anomaly-date screenshot always blocks.
  //    Screenshots A/C showing another product are context (redirects, relisting) and do not block.
  if (inp.productIdentity === 'MISMATCH' || S?.product_identity === 'MISMATCH') {
    sup.push(`product identity: ${inp.productIdentity}; anomaly-date screenshot: ${S?.product_identity ?? 'n/a'}${S?.visible_product_number ? ` (reads ${S.visible_product_number})` : ''}`);
    return vOut('NEEDS_MANUAL_REVIEW', 'PRODUCT_MISMATCH', 'S1_identity_mismatch', 'NOT_COMPARABLE', 'The anomaly-date screenshot or docs_json shows a different product, so the values cannot be compared.', 'Check the product URL / productNo mapping manually.');
  }
  if (inp.vision?.same_product_across_shots === 'NO') context.push('screenshots A/C may show a different product (context only)');

  // Team rule (netQuantity): a value without a measurement unit, or an item count, must not be extracted — whatever the page shows.
  if (kind === 'quantity' && ex?.state === 'UNPARSEABLE' && completeness.product_identity) {
    sup.push(`extracted ${show(inp.extractedAtDetection)}: ${ex.display}`);
    return vOut('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'Q1_not_a_net_quantity', 'MISMATCH',
      `The crawler stored ${show(inp.extractedAtDetection)} as the net quantity, but ${ex.display.replace(/^"[^"]*" /, 'it ')}. A net quantity needs a measurement unit (g, kg, ml, l, oz…); pack sizes and item counts must stay null.`,
      'Return null for netQuantity when no unit-bearing quantity is shown.', { cap: 79, reading: 'DISPLAYED', supporting: ['team rule: pack size / item-count fields and bare numbers are not a net quantity'] });
  }
  if (imageOnlyContradicted) con.push('the screenshot shows this section only as an image, but the extracted text is in the page DOM (alt text or hidden text?)');

  // 2. Is there an anomaly-date screenshot at all?
  if (!inp.screenshot?.url) {
    if (kind === 'price') return archivePath(inp, { reasonPrefix: 'No screenshot for the anomaly date. ', record, completeness, sup: [...sup, ...context] });
    if (spec?.dom) return domPath('there is no screenshot for the anomaly-date crawl');
    missing.push('no screenshot for the anomaly-date crawl');
    return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S0_no_screenshot', 'NOT_COMPARABLE', 'There is no screenshot for the anomaly-date crawl, so the extracted value cannot be checked.', 'Locate the crawl\'s screenshot, or review manually.');
  }
  if (inp.screenshot.dateMatches === false) {
    missing.push(`screenshot is from ${inp.screenshot.ts?.slice(0, 10) ?? 'another day'}, not the anomaly date ${inp.anomaly?.ts?.slice(0, 10) ?? ''}`);
    return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S0_screenshot_wrong_date', 'NOT_COMPARABLE', 'The only screenshot found is not from the anomaly date; comparing it would test a different crawl.', 'Locate the anomaly-date screenshot, or review manually.');
  }
  if (!kind) {
    missing.push(`no comparison rules for attribute ${attribute}`);
    return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S0_attribute_unsupported', 'NOT_COMPARABLE', `Attribute ${attribute} has no normalisation rules yet.`, 'Review manually.');
  }
  // 3. Was the screenshot analysed?
  if (!S) {
    const why = !inp.vision || inp.vision.analysed === false ? (inp.vision?.screenshot_comparison_summary?.startsWith('The anomaly-date screenshot could not be downloaded') ? 'could not be downloaded' : 'was not analysed (no vision model)') : 'was not readable by the vision model';
    if (kind === 'price') return archivePath(inp, { reasonPrefix: `The anomaly-date screenshot ${why}. `, record, completeness, sup: [...sup, ...context] });
    if (spec?.dom) return domPath(`the anomaly-date screenshot ${why}`);
    missing.push(`anomaly-date screenshot ${why}`);
    questions.add('ATTRIBUTE_VISIBILITY_UNKNOWN');
    return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S4_screenshot_not_analysed', 'NOT_COMPARABLE', 'The anomaly-date screenshot was not analysed, so the value on the page is unknown.', 'Enable the vision model, or read the screenshot manually.');
  }
  // 4. Identity must be established somewhere (docs/URL or the screenshot).
  if (!completeness.product_identity) {
    questions.add('IDENTITY_UNCONFIRMED');
    missing.push('product identity not established by docs_json, the product URL or the screenshot');
    return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S1_identity_unconfirmed', 'NOT_COMPARABLE', 'Product identity could not be confirmed, so the screenshot may show another product.', 'Confirm the product manually.');
  }
  // 5. Screenshot validity.
  if (S.website_error !== 'NONE') {
    sup.push(`anomaly-date screenshot shows ${S.website_error}`);
    return vOut('NEEDS_MANUAL_REVIEW', 'WEBSITE_ERROR', 'S2_website_error', 'NOT_COMPARABLE', `The anomaly-date screenshot shows ${S.website_error}; the product page itself is not visible.`, 'Re-crawl; review only if the retry also fails.', { retry: true });
  }
  if (S.page_loading_status !== 'FULLY_LOADED' || S.overlay_hides_attribute) {
    sup.push(`anomaly-date screenshot: loading=${S.page_loading_status}, overlay=${S.overlay_hides_attribute}`);
    questions.add('PAGE_NOT_LOADED');
    return vOut('NEEDS_MANUAL_REVIEW', S.overlay_hides_attribute ? 'WEBSITE_LOADING_ISSUE' : S.page_loading_status === 'PARTIAL' ? 'LAZY_LOADING_ISSUE' : 'WEBSITE_LOADING_ISSUE',
      'S3_not_loaded', 'NOT_COMPARABLE', 'The anomaly-date page was not fully rendered (or an overlay hides the attribute), so what is missing on it is not evidence either way.', 'Retry the crawl before a final decision.', { retry: true });
  }
  // Null anomalies: rules that need the detector's reason or the second look. Falls through when they don't apply.
  if (inp.nullCase && ex?.state === 'ABSENT' && extractedSource !== 'unknown') {
    const d = nullRules(inp.nullCase);
    if (d) return d;
  }
  // 6. Readable?
  if (!visionConclusive) {
    if (absenceUntrusted) context.push(`the screenshot does not show the ${spec!.label}; for this attribute that is not evidence (it often exists only in the page source, a collapsed section or below the captured area)`);
    if (spec?.dom) return domPath(absenceUntrusted ? `the ${spec!.label} is not visible on the screenshot` : `the ${spec!.label} could not be read on the screenshot`);
    questions.add('ATTRIBUTE_VISIBILITY_UNKNOWN');
    missing.push(`the ${spec!.label} could not be read on the anomaly-date screenshot`);
    return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S4_unreadable', 'NOT_COMPARABLE', `The ${spec!.label} could not be read on the anomaly-date screenshot.`, 'Read the screenshot manually.');
  }
  // 7. Extracted value for the same crawl known?
  if (extractedSource === 'unknown' || !ex) {
    missing.push('no extracted value recorded for the anomaly-date crawl');
    return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S5_extracted_unknown', 'NOT_COMPARABLE', 'The crawler\'s value for the anomaly-date crawl is not available, so there is nothing to compare with the screenshot.', 'Check the crawl record in Databricks.');
  }

  // Supporting facts (never change the outcome).
  const supporting: string[] = [];
  const histValues = inp.history?.distinct_values ?? [];
  const lastOk = inp.history?.last_success_before_anchor?.value ?? null;
  if (priceHistory && inp.history && inp.history.baseline_reliability !== 'NO_DATA') context.push(`history: last successful value ${lastOk ?? 'n/a'}, baseline ${inp.history.stable_baseline_value ?? 'n/a'} (${inp.history.baseline_reliability.toLowerCase()})`);
  const exStr = `extracted ${show(inp.extractedAtDetection)} (${ex.display})`;
  const svStr = (raw: unknown, n: NormValue | null) => `screenshot ${show(raw)}${n ? ` (${n.display})` : ''}`;

  // ---------- 8. The comparison ----------
  if (state === 'DISPLAYED') {
    // Faithful copy: identical text on both sides is a match even when the value doesn't parse (e.g. "460mL x 460ml").
    const literal = kind !== 'availability' && kind !== 'flag' && kind !== 'variants' && kind !== 'seller_type' && rawEqual(inp.extractedAtDetection, screenshotValueRaw);
    if (kind === 'variants' && sv?.state === 'VALUE' && (sv.value === 'HAS_VARIANTS' || sv.value === 'NO_VARIANTS')) {
      const has = sv.value === 'HAS_VARIANTS';
      const groupRule = 'team rule: extract groupId only for products with variants; not for single products';
      if (!has && ex.state === 'ABSENT') { sup.push(`no variant selector on the screenshot; ${exStr}`); return vOut('FALSE_ANOMALY', 'EXTRACTION_CORRECT', 'V1_single_product_no_group', 'BOTH_ABSENT', `The product has no variants on the anomaly-date screenshot and the crawler stored no group id (${show(inp.extractedAtDetection)}). A single product has no group id, so the extraction is correct.`, 'Mark as false positive. No crawler change needed.', { reading: 'DISPLAYED', supporting: [groupRule] }); }
      if (!has && ex.state === 'VALUE') { sup.push(`no variant selector on the screenshot; ${exStr}`); return vOut('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'V2_group_on_single_product', 'EXTRACTED_BUT_NOT_DISPLAYED', `The product has no variants on the anomaly-date screenshot, but the crawler stored a group id (${show(inp.extractedAtDetection)}). Group ids should only be extracted for products with variants.`, 'Return null for groupId when the product has no variants.', { reading: 'DISPLAYED', supporting: [groupRule] }); }
      if (has && ex.state === 'ABSENT') { sup.push(`variant selector on the screenshot; ${exStr}`); return vOut('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'V3_variants_without_group', 'MISSING_IN_EXTRACTION', `The anomaly-date screenshot shows selectable variants, but the crawler stored no group id (${show(inp.extractedAtDetection)}).`, 'Check the groupId selector for products with variants.', { reading: 'DISPLAYED', supporting: [groupRule] }); }
      return domPath('the group id itself is not visible on the screenshot (the product has variants)');
    }
    if (!literal && (!sv || sv.state !== 'VALUE')) {
      questions.add('ATTRIBUTE_VISIBILITY_UNKNOWN');
      missing.push(`the screenshot value "${screenshotValueRaw ?? ''}" is not a recognisable ${spec!.label}`);
      return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S4_value_unparseable', 'NOT_COMPARABLE', `The value read on the screenshot ("${screenshotValueRaw ?? ''}") is not a recognisable ${spec!.label}.`, 'Read the screenshot manually.');
    }
    if (kind === 'price' && S.out_of_stock_shown && av?.state === 'IN_STOCK') con.push('screenshot shows out-of-stock messaging but same-crawl structured data says in stock');
    if (kind === 'price' && av?.state === 'OUT_OF_STOCK' && !S.out_of_stock_shown) context.push('crawler flagged the product out of stock, but the screenshot shows a price (context only)');
    const svd: NormValue = sv ?? { state: 'UNPARSEABLE', value: String(screenshotValueRaw ?? ''), display: String(screenshotValueRaw ?? '') };
    if (kind === 'price' && sv?.state === 'VALUE' && sv.value === 0) {
      // Team rule: a price of 0.00 must not be extracted as the product price; null is the correct value.
      const zeroRule = 'team rule: a price of 0.00 must not be extracted as the product price; return null';
      if (ex.state === 'ABSENT') { sup.push(`the page shows ${screenshotValueRaw}; ${exStr}`); return vOut('FALSE_ANOMALY', 'EXTRACTION_CORRECT', 'S7_zero_price_not_extracted', 'BOTH_ABSENT', `The anomaly-date screenshot shows a price of ${screenshotValueRaw}, and the crawler stored no price (${show(inp.extractedAtDetection)}). A 0.00 price must not be extracted, so null is correct.`, 'Mark as false positive. No crawler change needed.', { reading: 'DISPLAYED', supporting: [zeroRule] }); }
      if (ex.state === 'VALUE' && ex.value === 0) { sup.push(`the page shows ${screenshotValueRaw}; ${exStr}`); return vOut('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'S9_zero_price_extracted', 'MISMATCH', `The crawler stored a price of ${show(inp.extractedAtDetection)}. A 0.00 price must not be extracted as the product price; it should be null.`, 'Return null when the displayed price is 0.00.', { reading: 'DISPLAYED', supporting: [zeroRule] }); }
    }
    if (literal) { /* falls through to the match below */ }
    else if (ex.state === 'ABSENT') {
      sup.push(`${svStr(screenshotValueRaw, svd)} is visible; ${exStr}`);
      if (kind === 'price' && av?.state === 'OUT_OF_STOCK') supporting.push('the product is out of stock but the retailer still shows the price, so it should have been extracted');
      return vOut('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'S8_displayed_not_extracted', 'MISSING_IN_EXTRACTION',
        `The anomaly-date screenshot shows the ${spec!.label} ${screenshotValueRaw} (${svd.display}), but the crawler stored no value (${show(inp.extractedAtDetection)}). The value is visible, so extraction failed.`,
        'Check the selector for this attribute against the page structure.', { reading: 'DISPLAYED', supporting });
    }
    else if (ex.state === 'UNPARSEABLE') {
      sup.push(`${svStr(screenshotValueRaw, svd)}; ${exStr}`);
      return vOut('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'S9_extracted_unparseable', 'MISMATCH',
        `The screenshot shows ${screenshotValueRaw} (${svd.display}); the crawler stored ${show(inp.extractedAtDetection)}, which is not a valid ${spec!.label}.`,
        'Fix the selector or parser for this attribute.', { reading: 'DISPLAYED', supporting });
    }
    const cmp = literal ? 'MATCH' : compareValues(kind, ex, svd);
    if (cmp === 'UNCERTAIN' || cmp === null) {
      if (spec?.dom) return domPath(`the screenshot text only partly overlaps the extracted ${spec!.label}`);
      questions.add('ATTRIBUTE_VISIBILITY_UNKNOWN');
      missing.push(`the screenshot and the extracted ${spec!.label} only partly overlap`);
      return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S9b_partial_overlap', 'NOT_COMPARABLE', `The ${spec!.label} on the screenshot (${show(screenshotValueRaw)}) only partly overlaps the extracted value (${show(inp.extractedAtDetection)}), so neither a match nor a mismatch is clear.`, 'Compare the two texts manually.');
    }
    if (cmp === 'MISMATCH' && kind === 'unit_price') {
      const misread = unitPriceMisread(ex, svd, inp.heroPrice, S.other_values_that_could_be_confused, cur, dec);
      if (misread) {
        context.push(`screenshot reading ${show(screenshotValueRaw)} not trusted: ${misread}`);
        return domPath(misread);
      }
    }
    if (cmp === 'MISMATCH') {
      sup.push(`${svStr(screenshotValueRaw, svd)} ≠ ${exStr}`);
      if (S.other_values_that_could_be_confused.length) supporting.push(`values on the page that could be confused: ${S.other_values_that_could_be_confused.join('; ')}`);
      return vOut('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'S9_value_mismatch', 'MISMATCH',
        `The crawler stored ${show(inp.extractedAtDetection)} (normalised ${ex.display}), but the anomaly-date screenshot shows ${screenshotValueRaw} (normalised ${svd.display}). They differ, so the extracted value is wrong.`,
        'Fix the selector to target the hero product\'s value.', { reading: 'DISPLAYED', supporting });
    }
    // MATCH → false anomaly. History only explains why the detector fired.
    sup.push(`${exStr} matches ${svStr(screenshotValueRaw, svd)}`);
    let rc: RootCause = 'EXTRACTION_CORRECT', detail: string | null = null;
    const Av = kind && A && valueStateOf(A, kind) === 'DISPLAYED' ? normalizeValue(kind, kind === 'availability' ? A.availability_shown : A.visible_attribute_value, { currency: cur, decimal: dec, side: 'screenshot' }) : null;
    const prev = Av?.state === 'VALUE' ? Av : kind === 'price' && lastOk != null ? normalizeValue('price', lastOk, { currency: cur, decimal: dec }) : null;
    if (prev && compareValues(kind, prev, svd) === 'MISMATCH') { rc = 'LEGITIMATE_VALUE_CHANGE'; detail = `previously ${prev.display}`; supporting.push(`the value changed from ${prev.display} to ${svd.display}; the retailer changed it and extraction followed`); }
    else if (inp.vision?.layout_changed) { rc = 'LAYOUT_CHANGE'; supporting.push('layout changed, extraction still correct'); }
    else if (histValues.length && kind === 'price' && histValues.some((h) => Math.abs(h - (svd.value as number)) < 0.01)) supporting.push('the same value appears in the 6-month history');
    if (identityOnShot) supporting.push('product number confirmed on the screenshot');
    if (C && valueStateOf(C, kind) === 'DISPLAYED') supporting.push('latest screenshot readable');
    return vOut('FALSE_ANOMALY', rc, 'S6_match', 'MATCH',
      `The crawler stored ${show(inp.extractedAtDetection)} (normalised ${ex.display}) and the anomaly-date screenshot shows ${screenshotValueRaw} (normalised ${svd.display}). They match, so the extraction is correct${rc === 'LEGITIMATE_VALUE_CHANGE' ? '; the value changed on the retailer site' : ''}.`,
      'Mark as false positive. No crawler change needed.', { reading: 'DISPLAYED', supporting, detail });
  }

  // state === 'ABSENT': the value is genuinely not shown for the hero product.
  const indicator = S.absence_evidence || (S.out_of_stock_shown ? S.out_of_stock_text || 'out-of-stock messaging' : null);
  if (ex.state === 'VALUE' || ex.state === 'UNPARSEABLE') {
    const confusers = S.other_values_that_could_be_confused.join('; ');
    sup.push(`screenshot shows no ${spec!.label}${indicator ? ` ("${indicator}")` : ''}; ${exStr}${confusers ? `; values on the page that could be confused: ${confusers}` : ''}`);
    return vOut('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'S10_extracted_not_displayed', 'EXTRACTED_BUT_NOT_DISPLAYED',
      `The anomaly-date screenshot shows no ${spec!.label} for the product${indicator ? ` ("${indicator}")` : ''}, but the crawler stored ${show(inp.extractedAtDetection)}. The extractor picked up a value that is not the product's ${spec!.label}.`,
      'Tighten the selector to the hero product; return null when no value is shown.', { reading: indicator ? 'ABSENT_EXPLAINED' : 'ABSENT_UNEXPLAINED', supporting });
  }
  // Both absent.
  if (!indicator) {
    questions.add('AVAILABILITY_UNKNOWN');
    missing.push(`the screenshot shows no ${spec!.label} and nothing on the page explains why`);
    return vOut('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S7b_absent_unexplained', 'BOTH_ABSENT',
      `Neither the crawler nor the screenshot has a ${spec!.label}, but nothing on the page shows why (no out-of-stock or "not available" message). It could be hidden by login, store selection or a rendering gap.`,
      'Check whether the retailer hides this value for this product.', { reading: 'ABSENT_UNEXPLAINED' });
  }
  sup.push(`screenshot confirms no ${spec!.label} is shown: "${indicator}"; crawler stored ${show(inp.extractedAtDetection)}`);
  const supporting2: string[] = [];
  let rule: RetailerRule | null = null;
  if (kind === 'price' && S.out_of_stock_shown) {
    if (av?.state === 'OUT_OF_STOCK') supporting2.push(`same-crawl availability: ${av.summary}`);
    if (av?.price_lost_when_oos_started) supporting2.push('the price disappeared on the crawl where the product went out of stock');
    rule = findRetailerRule(inp.retailer ?? '', attribute, 'OUT_OF_STOCK', inp.rules ?? RETAILER_RULES);
    if (rule) supporting2.push(`retailer rule ${rule.id} v${rule.version}: ${rule.basis}`);
  }
  return vOut('FALSE_ANOMALY', 'LEGITIMATE_WEBSITE_STATE_CHANGE', 'S7_absent_confirmed', 'BOTH_ABSENT',
    `The crawler stored no ${spec!.label} (${show(inp.extractedAtDetection)}) and the anomaly-date screenshot confirms none is shown ("${indicator}"). The extraction reflects the page, so this is not an extraction failure.`,
    'Mark as false positive. No crawler change needed.', { reading: 'ABSENT_EXPLAINED', supporting: supporting2, detail: S.out_of_stock_shown ? 'OUT_OF_STOCK' : 'VALUE_NOT_DISPLAYED', rule });
}

/** @deprecated name kept for older call sites */
export const decidePrice = decide;

// ---------- Fallback: archived page of the same crawl (price only, no screenshot analysis) ----------
function archivePath(inp: DecisionInput, x: { reasonPrefix: string; record: (r: ComparisonResult, f: ComparisonRecord['final_classification'], e: string) => ComparisonRecord; completeness: Record<string, boolean>; sup: string[] }): Decision {
  const cur = inp.currency ?? null;
  const rules = inp.rules ?? RETAILER_RULES;
  const extracted = normalizePrice(inp.extractedAtDetection, cur, inp.decimal ?? null);
  const page = inp.page?.page_state ? inp.page : null;
  const av = inp.availability ?? null;
  const sup = [...x.sup], con: string[] = [], missing: string[] = ['anomaly-date screenshot not analysed: decision from the archived page of the same crawl'], questions = new Set<OpenQuestion>();
  if (av?.state === 'CONFLICT') con.push(`availability sources disagree: ${av.summary}`);
  if (av && av.state !== 'UNKNOWN') sup.push(`availability: ${av.summary}`);
  if (av?.price_lost_when_oos_started) sup.push('history: the price disappeared on the same crawl where the product was first flagged out of stock');
  if (inp.extractedAtDetection === undefined) missing.push('no extracted value recorded for the anomaly-date crawl');
  let usedRule: RetailerRule | null = null;
  const path: Decision['evidence_path'] = page?.page_state === 'OK' ? 'ARCHIVE' : 'NONE';

  const out = (classification: Classification, root_cause: RootCause, rule_id: string, reason: string, recommended_action: string, o: { retry?: boolean; detail?: string | null; result?: ComparisonResult } = {}): Decision => {
    const score = scoreEvidence({ classification, root_cause, identity: inp.productIdentity, identityVision: false, visionOk: false, page, availability: av, history: inp.history, contradictions: con.length, extractedKnown: inp.extractedAtDetection !== undefined, decisionUsesOos: root_cause === 'LEGITIMATE_WEBSITE_STATE_CHANGE' });
    let cls = classification, why = x.reasonPrefix + reason, proposed: Decision['proposed'] = null, action = recommended_action;
    if (cls !== 'NEEDS_MANUAL_REVIEW' && score.score < 60) {
      proposed = { classification: cls, root_cause, reason };
      cls = 'NEEDS_MANUAL_REVIEW';
      why = `${x.reasonPrefix}Insufficient evidence without the screenshot (score ${score.score}). Proposed: ${classification} / ${root_cause}. ${reason}`;
      action = `Review the proposed classification. ${recommended_action}`;
    }
    const decided = cls !== 'NEEDS_MANUAL_REVIEW';
    const final = decided ? cls as 'TRUE_ANOMALY' | 'FALSE_ANOMALY' : 'MANUAL_REVIEW';
    return {
      classification: cls, root_cause, root_cause_detail: o.detail ?? null, rule_id, reason: why, recommended_action: action, retry_recommended: !!o.retry,
      confidence: !decided ? 'LOW' : score.score >= 60 ? 'MEDIUM' : 'LOW', confidence_score: score.score, score,
      eligibility: decided ? 'APPROVAL' : 'NONE',
      retailer_rule: usedRule ? { id: usedRule.id, version: usedRule.version, basis: usedRule.basis } : null,
      evidence_path: path, supporting_evidence: sup, contradictory_evidence: con, missing_evidence: missing,
      open_questions: decided ? [] : [...questions], evidence_completeness: x.completeness, proposed, availability: av,
      comparison: x.record(o.result ?? 'NOT_COMPARABLE', final, why),
    };
  };

  if (inp.productIdentity !== 'MATCH') {
    questions.add('IDENTITY_UNCONFIRMED');
    return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'N1_identity_unconfirmed', 'Product identity could not be established from docs_json, the product URL or the archived page.', 'Confirm the product manually.');
  }
  if (!page) {
    questions.add('ATTRIBUTE_VISIBILITY_UNKNOWN'); questions.add('PAGE_STATE_UNKNOWN');
    if (!av || av.state === 'UNKNOWN') questions.add('AVAILABILITY_UNKNOWN');
    return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'R0_no_page_evidence', 'No archived page evaluated either.', 'Enable the vision model or review the screenshot manually.');
  }
  if (page.page_state === 'BLOCKED') {
    sup.push(`archived page shows a block page ("${page.blocked_marker}")`);
    return out('NEEDS_MANUAL_REVIEW', 'WEBSITE_ERROR', 'N2_archive_blocked', 'The crawler received a CAPTCHA or block page; a missing price there is not an extraction failure.', 'Re-crawl; review only if the retry also fails.', { retry: true });
  }
  if (page.page_state !== 'OK') {
    sup.push(`archived page ${page.page_state.toLowerCase()} (${page.text_chars} chars)`);
    questions.add('PAGE_NOT_LOADED');
    return out('NEEDS_MANUAL_REVIEW', page.page_state === 'EMPTY' ? 'WEBSITE_LOADING_ISSUE' : 'UNKNOWN', 'N3_archive_unusable', 'The archived page is empty or unavailable.', 'Retry the crawl or check the screenshot manually.', { retry: page.page_state === 'EMPTY' });
  }
  if (inp.extractedAtDetection === undefined) return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'S5_extracted_unknown', 'The crawler\'s value for the anomaly-date crawl is not available.', 'Check the crawl record in Databricks.');
  const hero = page.jsonld.hero_offer;
  const heroPrice: NormalizedPrice | null = hero?.price != null ? normalizePrice(hero.price, hero.currency ?? cur) : null;
  if (heroPrice?.kind === 'value' && isAbsent(extracted) && av?.state !== 'OUT_OF_STOCK') {
    if (/present/i.test(String(inp.detector?.presence ?? ''))) sup.push('upstream detector also read a price on the page (input, not ground truth)');
    sup.push(`archived page structured data offers this product (productID ${hero!.productId}) at ${hero!.price} ${hero!.currency ?? ''}${hero!.availability ? `, ${hero!.availability}` : ''}; crawler stored ${show(inp.extractedAtDetection)}`);
    return out('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'N4_structured_price_not_extracted', 'The page the crawler received carries a price for this product, but extraction returned no value.', 'Check the price selector; confirm the price is displayed on the screenshot before changing it.', { result: 'MISSING_IN_EXTRACTION' });
  }
  const detectorAbsent = /absent/i.test(String(inp.detector?.presence ?? ''));
  const absentOnPage = !heroPrice && (detectorAbsent || (page.jsonld.found && !hero));
  const oos = av?.state === 'OUT_OF_STOCK';
  if (isAbsent(extracted) && oos && absentOnPage) {
    sup.push(`archived page has no price for this product${page.jsonld.found ? ` (structured data lists ${page.jsonld.offers_for_other_products} offers for other products only)` : ''}${detectorAbsent ? '; upstream detector also read the price as absent' : ''}`);
    // Without a screenshot, a confirmed retailer rule is required: nothing visual shows the price is hidden.
    const rule = findRetailerRule(inp.retailer ?? '', inp.attribute ?? 'extract.price', 'OUT_OF_STOCK', rules);
    if (!rule) {
      questions.add('RETAILER_RULE_MISSING');
      missing.push(`no confirmed rule that ${inp.retailer ?? 'this retailer'} hides the price of out-of-stock products (needed only when the screenshot is not analysed)`);
      return out('NEEDS_MANUAL_REVIEW', 'LEGITIMATE_WEBSITE_STATE_CHANGE', 'N6b_oos_rule_unknown', 'Out of stock with no price in the archived page, but without the screenshot this retailer\'s out-of-stock behaviour is not confirmed.', 'Analyse the screenshot, or confirm the retailer behaviour and propose a rule.', { detail: 'OUT_OF_STOCK' });
    }
    const have: Record<EvidenceKind, boolean> = { identity: true, availability_confirmed: oos, attribute_absent_on_page: absentOnPage, page_loaded: true };
    const lacking = rule.evidence_required.filter((k) => !have[k]);
    usedRule = rule;
    if (lacking.length) return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'N6c_rule_evidence_incomplete', `Retailer rule ${rule.id} applies only with ${lacking.join(', ')}.`, 'Collect the missing evidence or review manually.');
    sup.push(`retailer rule ${rule.id} v${rule.version}: ${rule.basis}`);
    return out('FALSE_ANOMALY', 'LEGITIMATE_WEBSITE_STATE_CHANGE', 'N6_oos_no_price_archive', 'The retailer marks the product out of stock and the page carries no price; the missing extracted price matches the source.', 'Mark as false positive in Anomaly Hub. No crawler change needed.', { detail: 'OUT_OF_STOCK', result: 'BOTH_ABSENT' });
  }
  if (!absentOnPage) questions.add('ATTRIBUTE_VISIBILITY_UNKNOWN');
  if (!av || av.state === 'UNKNOWN') questions.add('AVAILABILITY_UNKNOWN');
  return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'N10_archive_inconclusive', 'The archived page does not settle whether the price was shown.', 'Analyse the screenshot (vision model) or review it manually.');
}

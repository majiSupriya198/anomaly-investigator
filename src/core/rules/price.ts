// Deterministic price decision table. The model only supplies visual observations; the decision is made here.
import type { Classification, Confidence, RootCause } from '../types.js';
import { isAbsent, normalizePrice, pricesEqual, type NormalizedPrice } from '../normalize/price.js';
import type { HistoryStats } from '../history.js';
import type { VisionResult, VisionShotFinding } from '../../integrations/vision.js';

export interface PriceDecisionInput {
  extractedAtDetection: unknown;          // value the crawler stored for screenshot B (Hub evidence / DBX row)
  extractedLatest?: unknown;              // value stored for screenshot C
  productIdentity: 'MATCH' | 'MISMATCH' | 'UNCERTAIN';
  history: HistoryStats | null;
  vision: VisionResult | null;
  retailerAllowsMissingPriceWhenOOS: boolean;
}

export interface Decision {
  classification: Classification;
  root_cause: RootCause;
  confidence: Confidence;
  rule_id: string;
  reason: string;
  supporting_evidence: string[];
  contradictory_evidence: string[];
  recommended_action: string;
  retry_recommended: boolean;
  evidence_completeness: Record<string, boolean>;
}

const shot = (v: VisionResult | null, role: VisionShotFinding['role']) => v?.shots.find((s) => s.role === role && s.available);

export function decidePrice(inp: PriceDecisionInput): Decision {
  const B = shot(inp.vision, 'B_first_anomaly'), A = shot(inp.vision, 'A_previous_success'), C = shot(inp.vision, 'C_latest');
  const extracted = normalizePrice(inp.extractedAtDetection, 'EUR');
  const visibleB: NormalizedPrice | null = B?.attribute_visibility === 'VISIBLE' ? normalizePrice(B.visible_attribute_value, 'EUR') : null;
  const visibleA = A?.attribute_visibility === 'VISIBLE' ? normalizePrice(A.visible_attribute_value, 'EUR') : null;
  const sup: string[] = [], con: string[] = [];

  const completeness = {
    product_identity: inp.productIdentity === 'MATCH',
    screenshot_B: !!B,
    screenshot_A: !!A,
    screenshot_C: !!C,
    history: !!inp.history && inp.history.baseline_reliability !== 'NO_DATA',
    vision_conclusive: inp.vision?.verdict === 'CONCLUSIVE',
  };

  const out = (classification: Classification, root_cause: RootCause, rule_id: string, reason: string, recommended_action: string, retry = false): Decision => ({
    classification, root_cause, rule_id, reason, recommended_action, retry_recommended: retry,
    supporting_evidence: sup, contradictory_evidence: con, evidence_completeness: completeness,
    confidence: classification === 'NEEDS_MANUAL_REVIEW' ? 'LOW' : computeConfidence(completeness, inp, con.length),
  });

  if (inp.history?.notes.length) con.push(...inp.history.notes.map((n) => `history: ${n}`));
  if (visibleA && inp.history?.stable_baseline_value != null && pricesEqual(visibleA, normalizePrice(inp.history.stable_baseline_value)) === false)
    con.push(`Screenshot A shows ${A!.visible_attribute_value} but historical baseline is ${inp.history.stable_baseline_value}.`);

  // R1 product identity
  if (inp.productIdentity !== 'MATCH' || B?.product_identity === 'MISMATCH' || inp.vision?.same_product_across_shots === 'NO') {
    sup.push(`product identity: ${inp.productIdentity}; vision B: ${B?.product_identity ?? 'n/a'}; across shots: ${inp.vision?.same_product_across_shots ?? 'n/a'}`);
    const mismatch = inp.productIdentity === 'MISMATCH' || B?.product_identity === 'MISMATCH' || inp.vision?.same_product_across_shots === 'NO';
    if (mismatch) return out('NEEDS_MANUAL_REVIEW', 'PRODUCT_MISMATCH', 'R1_identity_mismatch', 'Screenshots and/or docs_json show different products.', 'Check product URL / productNo mapping manually.');
    return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'R1_identity_unconfirmed', 'Product identity could not be confirmed across docs_json and screenshots.', 'Confirm the product on the screenshot manually.');
  }
  if (!B) {
    return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'R0_no_screenshot', 'First-anomaly screenshot unavailable or unreadable.', 'Locate the crawl screenshot manually.');
  }
  // R2 access / error
  if (B.website_error !== 'NONE') {
    sup.push(`B shows ${B.website_error}`);
    return out('NEEDS_MANUAL_REVIEW', 'WEBSITE_ERROR', 'R2_website_error', `Retailer page returned ${B.website_error} at detection.`, 'Treat as access issue, not a selector bug; re-crawl.', true);
  }
  // R3 loading
  if (B.page_loading_status !== 'FULLY_LOADED' || B.overlay_hides_attribute) {
    sup.push(`B loading=${B.page_loading_status} overlay=${B.overlay_hides_attribute}`);
    if (C?.page_loading_status === 'FULLY_LOADED') sup.push('C fully loaded');
    return out('NEEDS_MANUAL_REVIEW', B.overlay_hides_attribute ? 'WEBSITE_LOADING_ISSUE' : (B.page_loading_status === 'PARTIAL' ? 'LAZY_LOADING_ISSUE' : 'WEBSITE_LOADING_ISSUE'),
      'R3_loading', 'Page was not fully rendered at detection.', 'Retry crawl; check whether the latest crawl resolved it.', true);
  }
  if (inp.vision?.verdict !== 'CONCLUSIVE' || B.attribute_visibility === 'UNCERTAIN') {
    con.push('vision inconclusive');
    return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'R0_inconclusive', 'Screenshot evidence is inconclusive.', 'Manual review of screenshots.');
  }

  // R4 value visible but not extracted
  if (visibleB?.kind === 'value' && isAbsent(extracted)) {
    sup.push(`B shows hero price ${B.visible_attribute_value}; crawler stored ${JSON.stringify(inp.extractedAtDetection)}`);
    return out('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'R4_visible_not_extracted', 'Price is visible on the retailer page but extraction returned no value.', 'Check price selector against the current page structure.');
  }
  // R5 extracted value differs from visible hero price, or a value was extracted where no hero price exists
  if (extracted.kind === 'value') {
    if (visibleB?.kind === 'value' && pricesEqual(visibleB, extracted) === false) {
      sup.push(`B hero price ${B.visible_attribute_value} ≠ extracted ${JSON.stringify(inp.extractedAtDetection)}`);
      return out('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'R5a_value_mismatch', 'Extracted price differs from the hero price on the page.', 'Fix selector to target the hero buy-box price.');
    }
    if (B.attribute_visibility === 'NOT_VISIBLE') {
      const confusers = B.other_values_that_could_be_confused.join('; ');
      sup.push(`No hero price on page; extracted ${JSON.stringify(inp.extractedAtDetection)}${confusers ? `; confusable values on page: ${confusers}` : ''}`);
      if (B.out_of_stock_shown) sup.push(`OOS shown: ${B.out_of_stock_text ?? 'yes'}`);
      return out('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'R5b_value_without_hero_price', 'A price was extracted although the page shows no hero price (likely picked up another number).', 'Tighten selector scope to the hero buy box; return null when no price is shown.');
    }
  }
  // R6 legitimate missing (OOS, no price shown)
  if (isAbsent(extracted) && B.attribute_visibility === 'NOT_VISIBLE' && B.out_of_stock_shown) {
    sup.push(`B out-of-stock: "${B.out_of_stock_text ?? ''}"; no hero price shown; extracted null`);
    if (inp.retailerAllowsMissingPriceWhenOOS)
      return out('FALSE_ANOMALY', 'VALUE_MISSING', 'R6_oos_no_price', 'Product is out of stock and the retailer shows no price; null extraction is correct.', 'No action. Consider suppressing price null-issues for OOS products on this retailer.');
    return out('NEEDS_MANUAL_REVIEW', 'VALUE_MISSING', 'R6b_oos_rule_unknown', 'OOS with no price, but retailer rule for missing price is not configured.', 'Confirm retailer business rule.');
  }
  // R7/R8 extraction matches the page
  if (visibleB?.kind === 'value' && pricesEqual(visibleB, extracted) === true) {
    sup.push(`extracted ${JSON.stringify(inp.extractedAtDetection)} matches B ${B.visible_attribute_value}`);
    if (visibleA?.kind === 'value' && pricesEqual(visibleA, visibleB) === false) {
      sup.push(`A showed ${A!.visible_attribute_value}`);
      return out('FALSE_ANOMALY', 'LEGITIMATE_VALUE_CHANGE', 'R7_legit_change', 'Retailer changed the price and extraction matches the page.', 'No action.');
    }
    if (inp.vision?.layout_changed) return out('FALSE_ANOMALY', 'LAYOUT_CHANGE', 'R8_layout_ok', 'Layout changed but extraction is still correct.', 'No action; monitor selector.');
    if (inp.history && inp.history.baseline_reliability === 'UNRELIABLE')
      return out('NEEDS_MANUAL_REVIEW', 'HISTORICAL_DATA_ISSUE', 'R9_baseline', 'Extraction matches page but historical baseline is unreliable.', 'Review historical records.');
    return out('FALSE_ANOMALY', 'LEGITIMATE_VALUE_CHANGE', 'R7b_matches_page', 'Extraction matches the retailer page.', 'No action.');
  }
  if (inp.history && inp.history.baseline_reliability === 'UNRELIABLE')
    return out('NEEDS_MANUAL_REVIEW', 'HISTORICAL_DATA_ISSUE', 'R9_baseline', 'Historical baseline unreliable.', 'Review historical records.');
  return out('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'R10_fallthrough', 'Evidence does not match a known pattern.', 'Manual review.');
}

/** Confidence from evidence completeness and agreement — not from the model's self-reported confidence. */
export function computeConfidence(c: Record<string, boolean>, inp: PriceDecisionInput, contradictions: number): Confidence {
  if (!c.product_identity || !c.screenshot_B || !c.vision_conclusive) return 'LOW';
  if (contradictions > 0) return 'LOW';
  const supporting = [c.screenshot_A, c.screenshot_C, c.history].filter(Boolean).length;
  if (supporting === 3 && inp.vision?.model_confidence !== 'LOW') return 'HIGH';
  if (supporting >= 1) return 'MEDIUM';
  return 'LOW';
}

// Evidence-based confidence: independent signals, each worth a fixed number of points. The vision model's own
// confidence is not a signal. Missing evidence earns no points; contradicting evidence costs points.
//
// Bands (initial, to be calibrated on engineer-reviewed samples):
//   ≥ 80           auto-eligible, only when all critical checks pass (identity on screenshot, conclusive vision, page loaded, no contradictions)
//   60–79          decision proposed for engineer approval (and the cap for any decision without conclusive vision)
//   < 60           manual review
import type { Classification, RootCause } from './types.js';
import type { HistoryStats } from './history.js';
import type { VisionShotFinding } from '../integrations/vision.js';
import type { AvailabilityAssessment } from './evidence/availability.js';
import type { PageEvidence } from './evidence/page.js';

export interface Signal { name: string; points: number; max: number; note: string }
export interface EvidenceScore { score: number; raw: number; capped_at: number | null; signals: Signal[]; contradictions: number }

export const NO_VISION_CAP = 79;
export const CONTRADICTION_PENALTY = 20;

export interface ScoreInput {
  classification: Classification; root_cause: RootCause;
  identity: 'MATCH' | 'MISMATCH' | 'UNCERTAIN'; identityVision: boolean;
  visionOk: boolean; B?: VisionShotFinding; A?: VisionShotFinding; C?: VisionShotFinding;
  page: PageEvidence | null; availability: AvailabilityAssessment | null; history: HistoryStats | null;
  contradictions: number; extractedKnown: boolean; decisionUsesOos: boolean;
}

export function scoreEvidence(i: ScoreInput): EvidenceScore {
  const s: Signal[] = [];
  const add = (name: string, points: number, max: number, note: string) => s.push({ name, points, max, note });

  add('product_identity', i.identity !== 'MATCH' ? 0 : i.identityVision && i.visionOk ? 20 : 12, 20,
    i.identity !== 'MATCH' ? i.identity.toLowerCase() : i.identityVision && i.visionOk ? 'confirmed on screenshot' : 'docs_json / product URL / archived page only');

  const loaded = i.visionOk && i.B?.page_loading_status === 'FULLY_LOADED' && i.B.website_error === 'NONE';
  add('page_state', loaded ? 10 : i.page?.page_state === 'OK' ? 6 : 0, 10, loaded ? 'screenshot B fully loaded' : i.page?.page_state === 'OK' ? 'archived page complete, not blocked' : 'unknown');

  // Archive: an offer naming this product is direct (15); absence inferred from offers for other products is indirect (10).
  const heroOffer = !!i.page?.jsonld.hero_offer, anyOffers = !!i.page?.jsonld.found;
  add('attribute_observation', i.visionOk ? 25 : heroOffer ? 15 : anyOffers ? 10 : 0, 25,
    i.visionOk ? `vision: ${i.B?.attribute_visibility}${i.B?.visible_attribute_value ? ` "${i.B.visible_attribute_value}"` : ''}` : heroOffer ? 'structured offer for this product on the archived page' : anyOffers ? 'archived page lists offers for other products only' : 'not observed');

  add('extracted_value', i.extractedKnown ? 10 : 0, 10, i.extractedKnown ? 'crawler value at detection known' : 'unknown');

  const av = i.availability;
  let cross = 0, crossNote = 'no availability evidence';
  if (av && av.state !== 'UNKNOWN' && av.state !== 'CONFLICT') {
    const agreeing = av.signals.filter((x) => (i.decisionUsesOos ? x.value === 'OUT_OF_STOCK' : x.value !== 'OUT_OF_STOCK')).length;
    cross = agreeing >= 2 ? 15 : agreeing === 1 ? 8 : 0;
    crossNote = `${agreeing} availability source(s) consistent with the decision`;
  } else if (av?.state === 'CONFLICT') crossNote = 'availability sources conflict';
  add('cross_attribute', cross, 15, crossNote);

  const h = i.history;
  let hp = 0, hn = 'no history';
  if (i.decisionUsesOos && av?.price_lost_when_oos_started) { hp = 10; hn = 'price lost on the same crawl the product went out of stock'; }
  else if (h?.baseline_reliability === 'RELIABLE' && h.baseline_stability !== 'SHIFTED') { hp = 10; hn = 'reliable, stable baseline'; }
  else if (h && h.baseline_reliability !== 'NO_DATA') { hp = 5; hn = `history present (${h.baseline_reliability.toLowerCase()})`; }
  add('history', hp, 10, hn);

  const corroborating = [i.A, i.C].filter((x) => i.visionOk && x && x.page_loading_status === 'FULLY_LOADED').length;
  add('screenshots_A_C', corroborating === 2 ? 10 : corroborating === 1 ? 5 : 0, 10, `${corroborating} of A/C usable`);

  const raw = s.reduce((n, x) => n + x.points, 0) - i.contradictions * CONTRADICTION_PENALTY;
  const cap = i.visionOk ? null : NO_VISION_CAP;
  const score = Math.max(0, Math.min(cap ?? 100, raw));
  if (i.contradictions) add('contradictions', -i.contradictions * CONTRADICTION_PENALTY, 0, `${i.contradictions} contradicting item(s)`);
  return { score, raw, capped_at: cap !== null && raw > cap ? cap : null, signals: s, contradictions: i.contradictions };
}

// ---------- compare-v3: confidence for a screenshot comparison ----------
// The comparison itself decides the classification; this score only says how strong the evidence behind it is
// (and gates automatic submission). History and other screenshots can add points but never take the decision away.
export interface ComparisonScoreInput {
  identity: 'MATCH' | 'MISMATCH' | 'UNCERTAIN'; identityOnScreenshot: boolean;
  screenshotSameDate: boolean; loaded: boolean;
  reading: 'DISPLAYED' | 'ABSENT_EXPLAINED' | 'ABSENT_UNEXPLAINED' | 'NONE';
  extractedSource: string;
  supporting: string[];      // independent facts consistent with the decision (availability, retailer rule, history, A/C)
  contradictions: number;    // same-crawl facts that disagree with the screenshot reading
}
export const COMPARISON_CONTRADICTION_PENALTY = 10;

export function scoreComparison(i: ComparisonScoreInput): EvidenceScore {
  const s: Signal[] = [];
  const add = (name: string, points: number, max: number, note: string) => s.push({ name, points, max, note });
  add('product_identity', i.identity !== 'MATCH' ? 0 : i.identityOnScreenshot ? 25 : 15, 25, i.identity !== 'MATCH' ? i.identity.toLowerCase() : i.identityOnScreenshot ? 'confirmed on the anomaly-date screenshot' : 'docs_json / product URL only');
  add('screenshot', i.screenshotSameDate && i.loaded ? 15 : 0, 15, i.screenshotSameDate ? (i.loaded ? 'anomaly-date screenshot, fully loaded' : 'anomaly-date screenshot not fully loaded') : 'not the anomaly-date screenshot');
  add('screenshot_reading', i.reading === 'DISPLAYED' || i.reading === 'ABSENT_EXPLAINED' ? 30 : i.reading === 'ABSENT_UNEXPLAINED' ? 15 : 0, 30,
    { DISPLAYED: 'value read on the screenshot', ABSENT_EXPLAINED: 'absence shown on the screenshot', ABSENT_UNEXPLAINED: 'value not shown, no explanation on the page', NONE: 'not read' }[i.reading]);
  const src = i.extractedSource;
  add('extracted_value', src === 'dbx_same_crawl' || src === 'docs_same_crawl' || src === 'provided' ? 15 : src === 'hub_evidence' ? 10 : src === 'issue_type' ? 5 : 0, 15, `extracted value from ${src.replace(/_/g, ' ')}`);
  const sup = Math.min(15, i.supporting.length * 5);
  add('supporting', sup, 15, i.supporting.length ? i.supporting.join('; ') : 'none');
  const raw = s.reduce((n, x) => n + x.points, 0) - Math.min(2, i.contradictions) * COMPARISON_CONTRADICTION_PENALTY;
  if (i.contradictions) add('contradictions', -Math.min(2, i.contradictions) * COMPARISON_CONTRADICTION_PENALTY, 0, `${i.contradictions} same-crawl fact(s) disagree with the screenshot`);
  return { score: Math.max(0, Math.min(100, raw)), raw, capped_at: null, signals: s, contradictions: i.contradictions };
}

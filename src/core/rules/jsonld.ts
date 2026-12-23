// JSON-LD (DOM) rules. They run after the screenshot rules in decide.ts and add a third source of evidence:
// extracted value, screenshot, structured data of the same crawl.
//   - No usable JSON-LD → the screenshot decision is returned untouched (same object).
//   - The page's structured data never says something was displayed. Decisions made here are capped at 79 (engineer approval).
//   - A page that did not load, an error page or another product on the screenshot stays with the screenshot rules.
import type { Decision, DecisionInput } from './decide.js';
import type { RootCause, Classification } from '../types.js';
import { attributeSpec, normalizeValue, type AttrKind } from '../compare/values.js';
import { ldNorm, sameLdValue } from '../evidence/jsonld.js';
import type { Signal } from '../confidence.js';

const CAP = 79;
/** Exact values, where two different readings are a real conflict. Texts are shortened and reworded in JSON-LD. */
const EXACT = new Set<AttrKind>(['price', 'quantity', 'rating', 'count', 'unit_price', 'identifier', 'short_text']);
const NULL_KINDS = new Set<AttrKind>([...EXACT, 'long_text']);
/** The screenshot rules could not use the page at all: structured data doesn't replace a page that didn't load or is another product. */
const PAGE_UNUSABLE = /^(S0_|S1_|S2_|S3_|S5_|N1_|N2_|N3_|NL9_)/;

export function applyJsonLd(base: Decision, inp: DecisionInput): Decision {
  const ld = inp.jsonld;
  const attribute = inp.attribute ?? 'extract.price', spec = attributeSpec(attribute), kind = spec?.kind;
  if (!ld || !spec || !kind || !ld.value || !ld.path || !base.comparison) return base;
  if (ld.identity.result !== 'MATCH' || !NULL_KINDS.has(kind) || PAGE_UNUSABLE.test(base.rule_id)) return base;
  const S = inp.vision?.analysed === false ? undefined : inp.vision?.shots.find((s) => s.role === 'anomaly_date' && s.available);
  if (!S) return base; // nobody looked at the page: "not visible on the screenshot" can't be claimed

  const o = { currency: inp.currency ?? null, decimal: inp.decimal ?? null, retailer: inp.retailer };
  const norm = (v: unknown) => normalizeValue(kind, v, { ...o, side: 'screenshot' });
  const ex = normalizeValue(kind, inp.extractedAtDetection, { ...o, side: 'extracted' });
  const agrees = (v: unknown) => ld.candidates.some((c) => sameLdValue(kind, norm(v), ldNorm(kind, c.value, o)) === 'MATCH');
  const q = (s: string) => `"${s.length > 120 ? `${s.slice(0, 119)}…` : s}"`;
  const at = `${ld.path} = ${q(ld.value)}`;
  const chk = inp.nullCase?.check ?? null;
  // What the screenshot shows: the first reading, or a text the second look accepted as the attribute.
  const displayed = base.comparison.screenshot_value_state === 'DISPLAYED';
  const seen = displayed ? S.visible_attribute_value : chk?.text_role === 'ATTRIBUTE_VALUE' ? chk.visible_text ?? chk.value_elsewhere : null;
  const seenOk = !!seen && norm(seen).state === 'VALUE';

  const build = (classification: Classification, root_cause: RootCause, rule_id: string, result: Decision['comparison']['result'], reason: string, recommended_action: string): Decision => {
    const decided = classification !== 'NEEDS_MANUAL_REVIEW';
    const src = base.comparison.extracted_source;
    const signals: Signal[] = [
      { name: 'product_identity', points: ld.identity.strong ? 25 : 15, max: 25, note: `JSON-LD: ${ld.identity.basis}` },
      { name: 'structured_data', points: 25, max: 25, note: at },
      { name: 'extracted_value', points: src === 'issue_type' ? 5 : src === 'hub_evidence' ? 10 : 15, max: 15, note: `extracted value from ${src.replace(/_/g, ' ')}` },
      { name: 'screenshot', points: seenOk && agrees(seen) ? 15 : 5, max: 15, note: seenOk ? `screenshot shows ${q(seen!)}` : 'the attribute is not visible on the loaded page' },
    ];
    const raw = signals.reduce((n, s) => n + s.points, 0), score = Math.min(raw, decided ? CAP : 59);
    return {
      ...base, classification, root_cause, root_cause_detail: null, rule_id, reason, recommended_action, retry_recommended: false,
      confidence: !decided ? 'LOW' : score >= 60 ? 'MEDIUM' : 'LOW', confidence_score: score, score: { score, raw, capped_at: raw > score ? score : null, signals, contradictions: 0 },
      eligibility: decided ? 'APPROVAL' : 'NONE', retailer_rule: null, evidence_path: decided && !seenOk ? 'ARCHIVE' : base.evidence_path,
      supporting_evidence: [...base.supporting_evidence, `JSON-LD of the same crawl: ${at}`, `screenshot rules alone: ${base.classification} (${base.rule_id})`],
      missing_evidence: decided ? ['decided with structured data, so it needs engineer approval'] : [reason],
      // A conflict is worth one targeted re-read of the screenshot (second stage) before an engineer has to look.
      open_questions: decided ? [] : ['ATTRIBUTE_VISIBILITY_UNKNOWN'], proposed: null,
      comparison: { ...base.comparison, result, final_classification: decided ? (classification as 'TRUE_ANOMALY' | 'FALSE_ANOMALY') : 'MANUAL_REVIEW', explanation: reason },
    };
  };
  const conflict = (why: string) => build('NEEDS_MANUAL_REVIEW', 'UNKNOWN', 'J4_dom_screenshot_conflict', 'NOT_COMPARABLE', why, 'Check which value is right for this product and variant: the page, or its structured data.');

  // ---------- Null: the crawler stored nothing ----------
  if (ex.state === 'ABSENT') {
    if (!ld.usable) return base;
    if (seenOk) {
      if (agrees(seen) || !EXACT.has(kind)) { // Scenario B
        if (base.classification === 'TRUE_ANOMALY') return base;
        return build('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'J2_dom_and_screenshot', 'MISSING_IN_EXTRACTION',
          `Attribute is available in both the DOM and screenshot, but the extraction returned null. The screenshot shows ${q(seen!)} and the JSON-LD has ${at}.`, 'Check the selector for this attribute; the structured data also has it.');
      }
      if (sameLdValue(kind, norm(seen), ldNorm(kind, ld.value, o)) !== 'MISMATCH') return base;
      // Team decision (2026-12-23): for the net quantity the JSON-LD is preferred over the page when the two differ.
      if (attribute === 'extract.netQuantity' && ld.identity.strong) return build('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'J6_dom_preferred', 'MISSING_IN_EXTRACTION',
        `Attribute is available in both the DOM and screenshot, but the extraction returned null. The two differ: the screenshot reading is ${q(seen!)} and the JSON-LD has ${at}. For the net quantity the JSON-LD is preferred, so ${q(ld.value)} is the value to extract.`, 'Extract the net quantity from the JSON-LD.');
      // Scenario F: both have a value, and they are different.
      return conflict(`The screenshot shows the ${spec.label} ${q(seen!)}, but the JSON-LD of the same crawl has ${at}. The two could describe different variants, or the structured data is out of date, so the sample is not classified automatically.`);
    }
    // Team decision (2026-12-23): out of stock is recorded in outOfStock; a price that is still available must be extracted too.
    if (S.out_of_stock_shown && (kind === 'price' || kind === 'unit_price')) {
      const stored = inp.availability?.signals.filter((x) => x.source === 'crawler_same_crawl' || x.source === 'docs_json') ?? [];
      return build('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'J1_dom_only', 'MISSING_IN_EXTRACTION',
        `Attribute is available in the DOM through JSON-LD structured data but is not visible in the screenshot. The attribute was not extracted, resulting in a True Anomaly. JSON-LD: ${at}. The page shows the product as out of stock (${q(S.out_of_stock_text ?? 'out of stock')}) and hides the ${spec.label}: outOfStock should be true, and the available ${spec.label} should be extracted as well.${stored.length && !stored.some((x) => x.value === 'OUT_OF_STOCK') ? ' The crawler did not flag this crawl as out of stock, so check outOfStock too.' : ''}`,
        `Read the ${spec.label} from the JSON-LD when the page hides it, and keep outOfStock true.`);
    }
    // A name behind an "unavailable" page can belong to another listing (team rule).
    if (S.out_of_stock_shown && attribute === 'extract.name') return base;
    if ((kind === 'rating' || kind === 'count') && (/no (reviews|ratings)|not (been )?(reviewed|rated)|be the first/i.test(S.absence_evidence ?? '') || base.rule_id === 'NL11_no_reviews_yet'))
      return conflict(`The screenshot says the product has no reviews, but the JSON-LD of the same crawl has ${at}. The two disagree.`);
    if (base.classification === 'TRUE_ANOMALY') return base;
    // Scenario A
    return build('TRUE_ANOMALY', 'EXTRACTION_FAILURE', 'J1_dom_only', 'MISSING_IN_EXTRACTION',
      `Attribute is available in the DOM through JSON-LD structured data but is not visible in the screenshot. The attribute was not extracted, resulting in a True Anomaly. JSON-LD: ${at}.${kind === 'short_text' && S.visible_product_name && attribute !== 'extract.name' && S.visible_product_name.toLowerCase().includes(ld.value.toLowerCase()) ? ` The page has no separate ${spec.label}; the name only appears inside the product title ${q(S.visible_product_name)}.` : ''}`, 'Read the value from the JSON-LD when the page does not show it.');
  }

  // ---------- Non-null: the crawler stored a value ----------
  // A screenshot match is two sources against one: it stands, whatever the JSON-LD says.
  if (!EXACT.has(kind) || ex.state !== 'VALUE' || base.rule_id === 'S6_match' || base.rule_id.startsWith('Q1_')) return base;
  const same = agrees(inp.extractedAtDetection);
  if (same) {
    if (base.rule_id === 'S9_value_mismatch' && attribute === 'extract.netQuantity' && ld.usable && ld.identity.strong) return build('FALSE_ANOMALY', 'EXTRACTION_CORRECT', 'J6_dom_preferred', 'MATCH',
      `The extracted value matches the product's structured data in the DOM (${at}). The screenshot reading is different (${q(String(S.visible_attribute_value))}); for the net quantity the JSON-LD is preferred, so the extraction is correct.`, 'Mark as false positive (approval: structured data and the page differ).');
    if (base.rule_id === 'S10_extracted_not_displayed' && S.out_of_stock_shown && ld.usable && (kind === 'price' || kind === 'unit_price')) return build('FALSE_ANOMALY', 'EXTRACTION_CORRECT', 'J5_dom_match', 'MATCH',
      `The extracted value matches the product's structured data in the DOM (${at}). The page shows the product as out of stock and hides the ${spec.label}; an available ${spec.label} should still be extracted, so the extraction is correct.`, 'Mark as false positive (approval: structured data, not the rendered page).');
    // Scenario F: the crawler and the structured data agree, and the screenshot reading says otherwise.
    if (base.rule_id === 'S9_value_mismatch') return conflict(`The crawler stored ${q(String(inp.extractedAtDetection))}, which is also what the JSON-LD has (${at}), but the screenshot shows ${q(String(S.visible_attribute_value))}. The two page sources disagree.`);
    if (base.rule_id === 'S10_extracted_not_displayed') return conflict(`The crawler stored ${q(String(inp.extractedAtDetection))}, which is also what the JSON-LD has (${at}), but the screenshot shows no ${spec.label}. The value comes from the structured data; whether it should be extracted when the page doesn't show it needs a decision.`);
    if (base.classification !== 'NEEDS_MANUAL_REVIEW' || seenOk || !ld.usable) return base;
    return build('FALSE_ANOMALY', 'EXTRACTION_CORRECT', 'J5_dom_match', 'MATCH',
      `The extracted value matches the product's structured data in the DOM (${at}). The attribute is not visible in the screenshot. The extraction is correct.`, 'Mark as false positive (approval: structured data, not the rendered page).');
  }
  if (!ld.usable || seenOk || sameLdValue(kind, ex, ldNorm(kind, ld.value, o)) !== 'MISMATCH') return base;
  if (base.classification === 'TRUE_ANOMALY') return base; // already wrong by the screenshot; the DOM finding is shown next to it
  // The extracted text also occurs elsewhere in the page source: the page contradicts itself.
  if (base.rule_id === 'D1_value_in_dom') return conflict(`The crawler stored ${q(String(inp.extractedAtDetection))}, which occurs in the page source, but the product's JSON-LD has ${at}. The attribute is not visible in the screenshot, so neither is confirmed.`);
  // Scenario C
  return build('TRUE_ANOMALY', 'INCORRECT_EXTRACTION', 'J3_dom_value_differs', 'MISMATCH',
    `The extracted value does not match the corresponding structured product information available in the DOM. The attribute is not visible in the screenshot. The crawler stored ${q(String(inp.extractedAtDetection))}; the JSON-LD has ${at}.`, 'Fix the selector so it reads this product\'s value.');
}

// Vision provider interface + Claude implementation (forced tool use → structured JSON).
import Anthropic from '@anthropic-ai/sdk';

// anomaly_date is the primary screenshot: the crawl the Hub flagged. A and C are context only.
// B_first_anomaly is kept only so price-v1/v2 results stored before compare-v3 still display.
export type ShotRole = 'anomaly_date' | 'A_previous_success' | 'C_latest' | 'B_first_anomaly';
export type ValueState = 'DISPLAYED' | 'ABSENT' | 'UNREADABLE';

export interface VisionShotInput {
  role: ShotRole; url: string; crawledAt?: string; extractedValue?: unknown;
  image?: { data: Buffer; mediaType: string };
  /** Full-page attributes: the page as consecutive vertical tiles (top to bottom). Takes precedence over `image`. */
  images?: { data: Buffer; mediaType: string }[];
  /** Whether the tiles reach the bottom of the page. */
  coverage?: 'full' | 'partial';
}
export interface VisionRequest {
  retailer: string; attribute: string; productNo?: string; productName?: string;
  attributeLabel?: string; attributeHint?: string;   // from the attribute registry
  guidance?: string[];   // team false-positive rules for this attribute (config/fp-feedback-rules.json)
  shots: VisionShotInput[];
  focus?: string;   // second stage: the specific question left open by the first analysis
}

export interface VisionShotFinding {
  role: ShotRole;
  available: boolean;
  product_identity: 'MATCH' | 'MISMATCH' | 'UNCERTAIN';
  visible_product_name: string | null;
  visible_product_number: string | null;
  page_loading_status: 'FULLY_LOADED' | 'PARTIAL' | 'SPINNER_OR_SKELETON' | 'BLANK';
  website_error: 'NONE' | 'CAPTCHA' | 'ACCESS_DENIED' | 'HTTP_ERROR' | 'OTHER_ERROR';
  overlay_hides_attribute: boolean;
  attribute_visibility: 'VISIBLE' | 'NOT_VISIBLE' | 'UNCERTAIN';
  visible_attribute_value: string | null;   // exactly as shown, e.g. "795,- €"
  attribute_location: string | null;        // e.g. "buy box right of gallery"
  attribute_bbox: [number, number, number, number] | null; // normalised 0..1 x,y,w,h
  value_state?: ValueState;                 // compare-v3: DISPLAYED / genuinely ABSENT / UNREADABLE
  absence_evidence?: string | null;         // what shows the value is absent, quoted (e.g. "Sold out", "No reviews yet")
  availability_shown?: 'IN_STOCK' | 'OUT_OF_STOCK' | 'UNKNOWN';
  out_of_stock_shown: boolean;
  out_of_stock_text: string | null;
  other_values_that_could_be_confused: string[]; // e.g. loyalty points, related-product prices
  observations: string;
}

export interface VisionResult {
  shots: VisionShotFinding[];
  layout_changed: boolean | null;
  legitimate_value_change: boolean | null;
  same_product_across_shots: 'YES' | 'NO' | 'UNCERTAIN';
  screenshot_comparison_summary: string;
  model_confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  verdict: 'CONCLUSIVE' | 'INCONCLUSIVE';
  /** false when no model looked at the screenshots (mock provider, or no anomaly-date screenshot). Absent = analysed. */
  analysed?: boolean;
}

/** Null anomalies: a second, targeted look at the anomaly-date screenshot, after the blind reading. */
export interface ClaimRequest {
  retailer: string; attribute: string; attributeLabel: string; attributeHint: string; guidance?: string[];
  productName?: string; productNo?: string;
  /** The detector's full explanation: where it expected the value and what it counts as valid. A reference, not an answer. */
  detectorNotes?: string | null;
  candidate: string | null;    // a text that may or may not be the attribute's value; null = none was reported
  images: { data: Buffer; mediaType: string }[];
  coverage?: 'full' | 'partial';
}
export interface ClaimCheck {
  claimed_text_visible: 'YES' | 'NO' | 'UNREADABLE' | 'NOT_ASKED';
  visible_text: string | null;       // the text as printed on the page
  text_role: 'ATTRIBUTE_VALUE' | 'EXCLUDED_BY_RULE' | 'OTHER_PRODUCT' | 'ONLY_IN_IMAGE' | 'DIFFERENT_ATTRIBUTE' | 'NOT_FOUND';
  rule_applied: string | null;
  value_elsewhere: string | null;    // the attribute's value, when the page shows one other than the candidate
  collapsed_section: string | null;  // heading of a closed accordion / tab that would hold the attribute
  page_complete: boolean;
  /** Whether the page meets what the detector's notes expect of a valid value (place, format, rules). Absent in older results. */
  meets_expectation?: 'YES' | 'NO' | 'UNCLEAR' | 'NO_EXPECTATION';
  expectation_note?: string | null;
  explanation: string;
}

export interface VisionProvider {
  name: string;
  compare(req: VisionRequest): Promise<VisionResult>;
  checkClaim?(req: ClaimRequest): Promise<ClaimCheck>;
}

export const CLAIM_TOOL = {
  name: 'report_claim_check',
  description: 'Report whether a candidate text is shown on the screenshot and whether it is the attribute value.',
  input_schema: {
    type: 'object' as const,
    properties: {
      claimed_text_visible: { type: 'string', enum: ['YES', 'NO', 'UNREADABLE', 'NOT_ASKED'] },
      visible_text: { type: ['string', 'null'] },
      text_role: { type: 'string', enum: ['ATTRIBUTE_VALUE', 'EXCLUDED_BY_RULE', 'OTHER_PRODUCT', 'ONLY_IN_IMAGE', 'DIFFERENT_ATTRIBUTE', 'NOT_FOUND'] },
      rule_applied: { type: ['string', 'null'] },
      value_elsewhere: { type: ['string', 'null'] },
      collapsed_section: { type: ['string', 'null'] },
      page_complete: { type: 'boolean' },
      meets_expectation: { type: 'string', enum: ['YES', 'NO', 'UNCLEAR', 'NO_EXPECTATION'] },
      expectation_note: { type: ['string', 'null'] },
      explanation: { type: 'string' },
    },
    required: ['claimed_text_visible', 'visible_text', 'text_role', 'rule_applied', 'value_elsewhere', 'collapsed_section', 'page_complete', 'meets_expectation', 'expectation_note', 'explanation'],
  },
};

export const CLAIM_SYSTEM = `You verify a retailer product page screenshot for one attribute of the hero (main) product.
You may be given a CANDIDATE TEXT found by an automated tool. The tool is often wrong: it may quote text that is not on the page,
that belongs to another product, or that does not count as this attribute. Judge only what you can see.
- claimed_text_visible: is the candidate (or clearly the same text, allowing for translation or small wording differences) printed on
  the screenshot? NOT_ASKED when no candidate is given.
- visible_text: copy the text exactly as printed; null when it is not there.
- text_role: ATTRIBUTE_VALUE only if the text is this attribute's value for the hero product under the definition and team rules given.
  EXCLUDED_BY_RULE when a team rule or the definition excludes it: put that rule, shortened, in rule_applied. If the definition or a rule
  names a dedicated section and the text sits under another heading (for example "From the manufacturer" instead of "Description"), it is
  excluded. The tool's opinion never overrides a team rule. OTHER_PRODUCT for related or sponsored products, and for any size, pack or
  colour option that is not the selected one: a value printed inside an unselected option tile belongs to that option. ONLY_IN_IMAGE when it is part of a picture. DIFFERENT_ATTRIBUTE for other information.
  NOT_FOUND when it is not on the page or no candidate was given.
- value_elsewhere: if the page shows a valid value of this attribute other than the candidate, copy it; otherwise null.
- collapsed_section: if a closed accordion, unopened tab or "read more" link would normally hold this attribute (for example a closed
  "Product details", "Ingredients" or "Label info" heading), copy its heading; otherwise null. An open section is not collapsed.
- page_complete: false when any part of the main product area is a grey placeholder block, skeleton, spinner or large blank area.
- You may also get DETECTOR NOTES: the tool's explanation. Use them as a reference for what a valid value looks like: the heading or
  section it should sit under, the format it needs (for example separate list items, a labelled field, a unit) and what is excluded.
  Go to that place on the screenshot and check it yourself. The notes' statements about this page may be wrong, and where the notes and
  the team rules disagree, the team rules win.
- meets_expectation: YES when the page shows a value in the expected place and format; NO when the text there does not meet it (for
  example one running paragraph where a list is required) or nothing is there; UNCLEAR when you can't tell; NO_EXPECTATION without notes
  or when they state none. If the format or place required is not met, the text is not ATTRIBUTE_VALUE: use EXCLUDED_BY_RULE.
- expectation_note: in one short sentence, what was expected and what the page shows instead or in line with it; null without notes.
- explanation: one or two plain English sentences naming the text, section or message you relied on.`;

export function claimParts(req: ClaimRequest): PromptPart[] {
  const parts: PromptPart[] = [{ kind: 'text', text: `Retailer: ${req.retailer}\nAttribute: ${req.attribute} (${req.attributeLabel})\nDefinition: ${req.attributeHint}\n` +
    `Hero product: ${req.productName ?? '?'} (productNo ${req.productNo ?? '?'})\n${req.candidate ? `CANDIDATE TEXT: ${JSON.stringify(req.candidate.slice(0, 600))}` : 'No candidate text was reported. Check for a value or a closed section.'}` }];
  if (req.detectorNotes) parts.push({ kind: 'text', text: `DETECTOR NOTES (reference for what is expected; verify on the screenshot):\n${req.detectorNotes.slice(0, 1500)}` });
  if (req.guidance?.length) parts.push({ kind: 'text', text: `Team rules for this attribute:\n${req.guidance.map((g) => `- ${g}`).join('\n')}` });
  req.images.forEach((im, i) => {
    parts.push({ kind: 'text', text: `Screenshot part ${i + 1}/${req.images.length}${i === req.images.length - 1 && req.coverage === 'partial' ? ' (the page continues below)' : ''}` });
    parts.push({ kind: 'image', mediaType: im.mediaType, data: im.data });
  });
  return parts;
}

const SHOT_SCHEMA = {
  type: 'object',
  properties: {
    role: { type: 'string', enum: ['anomaly_date', 'A_previous_success', 'C_latest'] },
    available: { type: 'boolean' },
    product_identity: { type: 'string', enum: ['MATCH', 'MISMATCH', 'UNCERTAIN'] },
    visible_product_name: { type: ['string', 'null'] },
    visible_product_number: { type: ['string', 'null'] },
    page_loading_status: { type: 'string', enum: ['FULLY_LOADED', 'PARTIAL', 'SPINNER_OR_SKELETON', 'BLANK'] },
    website_error: { type: 'string', enum: ['NONE', 'CAPTCHA', 'ACCESS_DENIED', 'HTTP_ERROR', 'OTHER_ERROR'] },
    overlay_hides_attribute: { type: 'boolean' },
    attribute_visibility: { type: 'string', enum: ['VISIBLE', 'NOT_VISIBLE', 'UNCERTAIN'] },
    visible_attribute_value: { type: ['string', 'null'] },
    attribute_location: { type: ['string', 'null'] },
    attribute_bbox: { type: ['array', 'null'], items: { type: 'number' }, minItems: 4, maxItems: 4 },
    value_state: { type: 'string', enum: ['DISPLAYED', 'ABSENT', 'UNREADABLE'] },
    absence_evidence: { type: ['string', 'null'] },
    availability_shown: { type: 'string', enum: ['IN_STOCK', 'OUT_OF_STOCK', 'UNKNOWN'] },
    out_of_stock_shown: { type: 'boolean' },
    out_of_stock_text: { type: ['string', 'null'] },
    other_values_that_could_be_confused: { type: 'array', items: { type: 'string' } },
    observations: { type: 'string' },
  },
  required: ['role', 'available', 'product_identity', 'page_loading_status', 'website_error', 'overlay_hides_attribute',
    'attribute_visibility', 'visible_attribute_value', 'value_state', 'absence_evidence', 'availability_shown', 'out_of_stock_shown', 'other_values_that_could_be_confused', 'observations'],
};

export const TOOL = {
  name: 'report_screenshot_comparison',
  description: 'Report what each screenshot shows for the affected attribute of the hero product.',
  input_schema: {
    type: 'object' as const,
    properties: {
      shots: { type: 'array', items: SHOT_SCHEMA },
      layout_changed: { type: ['boolean', 'null'] },
      legitimate_value_change: { type: ['boolean', 'null'] },
      same_product_across_shots: { type: 'string', enum: ['YES', 'NO', 'UNCERTAIN'] },
      screenshot_comparison_summary: { type: 'string' },
      model_confidence: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
      verdict: { type: 'string', enum: ['CONCLUSIVE', 'INCONCLUSIVE'] },
    },
    required: ['shots', 'layout_changed', 'legitimate_value_change', 'same_product_across_shots', 'screenshot_comparison_summary', 'model_confidence', 'verdict'],
  },
};

export const SYSTEM = `You are a meticulous ecommerce QA engineer reading retailer product-page screenshots taken by a crawler.
The PRIMARY screenshot has role anomaly_date: it was captured on the date the anomaly was detected. Your job is to read the
affected attribute of the hero (main) product on it, exactly as displayed. Screenshots A_previous_success and C_latest, if given,
are context only (layout, identity); never use them to fill in a value for anomaly_date.
Rules:
- Read values exactly as rendered. Never infer, guess or invent a value you cannot read clearly.
- value_state: DISPLAYED when the value is shown and readable; ABSENT when the relevant area is fully visible and loaded and the
  value is genuinely not shown for the hero product; UNREADABLE when you cannot tell (cropped, blurred, covered, not loaded,
  relevant area outside the screenshot). Prefer UNREADABLE over guessing.
- When ABSENT, quote in absence_evidence what shows the absence (e.g. an out-of-stock banner, "No reviews yet", "Price on request").
  If nothing on the page explains the absence, set absence_evidence to null.
- availability_shown: OUT_OF_STOCK for explicit out-of-stock / sold-out / unavailable messaging or a disabled purchase button;
  IN_STOCK when an active add-to-cart or buy option is shown; UNKNOWN otherwise. Also set out_of_stock_shown / out_of_stock_text.
- Values that could be mistaken for the attribute (loyalty points such as "+795", instalments, strike-through prices, shipping
  costs, values of related or recommended products) go in other_values_that_could_be_confused, never in visible_attribute_value.
- Flag spinners, skeletons, blank areas, cookie/consent overlays, CAPTCHAs, "access denied" or HTTP error pages.
- Check that the page is the expected product (name and product number) and report product_identity per screenshot.
- If the attribute's text appears only inside an image (a photo of the label, packaging or a banner), it is not extractable text:
  set value_state ABSENT and absence_evidence "only in an image: <what the image shows>".
- For yes/no attributes (the attribute hint says so), always answer visible_attribute_value "YES" or "NO" (or HAS_VARIANTS / NO_VARIANTS)
  with value_state DISPLAYED once you can see the relevant part of the page; use UNREADABLE only if you can't tell.
- verdict refers to the anomaly_date screenshot: CONCLUSIVE when you determined value_state DISPLAYED or ABSENT for it, else INCONCLUSIVE.`;

export type PromptPart = { kind: 'text'; text: string } | { kind: 'image'; mediaType: string; data: Buffer };

/** The user-turn content shared by every provider: request header, then one header line (+ image) per shot. */
export function promptParts(req: VisionRequest): PromptPart[] {
  const parts: PromptPart[] = [{
    kind: 'text',
    text: `Retailer: ${req.retailer}\nAffected attribute: ${req.attribute}${req.attributeLabel ? ` (${req.attributeLabel})` : ''}\n` +
      (req.attributeHint ? `What to read: ${req.attributeHint}\n` : '') +
      `Expected product: ${req.productName ?? '?'} (productNo ${req.productNo ?? '?'})\n` +
      `You will receive up to three screenshots in order. Report one entry in "shots" per role listed below, including roles whose screenshot is unavailable (available=false).` +
      (req.focus ? `\nFocus question: ${req.focus}` : ''),
  }];
  if (req.guidance?.length) parts.push({ kind: 'text', text: `Team rules for reading this attribute (from reviewed false positives):\n${req.guidance.map((g) => `- ${g}`).join('\n')}` });
  for (const s of req.shots) {
    // The crawler's value is deliberately not shown: the model reads the page blind, the comparison happens in code.
    const imgs = s.images?.length ? s.images : s.image ? [s.image] : [];
    const label = `--- ${s.role}${s.role === 'anomaly_date' ? ' (PRIMARY)' : ' (context only)'} | crawled ${s.crawledAt ?? '?'}`;
    if (!imgs.length) { parts.push({ kind: 'text', text: `${label} | NO SCREENSHOT AVAILABLE` }); continue; }
    if (imgs.length === 1) { parts.push({ kind: 'text', text: `${label} | image follows` }); parts.push({ kind: 'image', mediaType: imgs[0]!.mediaType, data: imgs[0]!.data }); continue; }
    parts.push({ kind: 'text', text: `${label} | full page in ${imgs.length} consecutive tiles, top to bottom${s.coverage === 'partial' ? ' (the page continues below the last tile)' : ' (the last tile reaches the bottom of the page)'}. Treat them as one screenshot.` });
    imgs.forEach((im, i) => { parts.push({ kind: 'text', text: `${s.role} part ${i + 1}/${imgs.length}` }); parts.push({ kind: 'image', mediaType: im.mediaType, data: im.data }); });
  }
  return parts;
}

export class ClaudeVisionProvider implements VisionProvider {
  name: string;
  private client: Anthropic;
  constructor(private model = process.env.VISION_MODEL ?? 'claude-opus-5-5') {
    this.name = `claude:${model}`;
    this.client = new Anthropic({ baseURL: process.env.ANTHROPIC_BASE_URL || undefined, apiKey: process.env.ANTHROPIC_API_KEY || undefined, maxRetries: 3 });
  }

  async compare(req: VisionRequest): Promise<VisionResult> { return this.ask<VisionResult>(SYSTEM, TOOL, promptParts(req)); }
  async checkClaim(req: ClaimRequest): Promise<ClaimCheck> { return this.ask<ClaimCheck>(CLAIM_SYSTEM, CLAIM_TOOL, claimParts(req)); }

  private async ask<T>(system: string, tool: Anthropic.Tool, parts: PromptPart[]): Promise<T> {
    const content: Anthropic.ContentBlockParam[] = parts.map((p) => p.kind === 'text'
      ? { type: 'text', text: p.text }
      : { type: 'image', source: { type: 'base64', media_type: p.mediaType as 'image/jpeg', data: p.data.toString('base64') } });
    const msg = await this.client.messages.create({
      model: this.model, max_tokens: 4000, system,
      tools: [tool], tool_choice: { type: 'tool', name: tool.name },
      messages: [{ role: 'user', content }],
    });
    const block = msg.content.find((b) => b.type === 'tool_use');
    if (!block || block.type !== 'tool_use') throw new Error('Vision model returned no structured result');
    return block.input as T;
  }
}

/** Deterministic stand-in for tests/local dev without model access. Always INCONCLUSIVE. */
export class MockVisionProvider implements VisionProvider {
  name = 'mock';
  async compare(req: VisionRequest): Promise<VisionResult> {
    return {
      shots: req.shots.map((s) => ({
        role: s.role, available: !!(s.image || s.images?.length), product_identity: 'UNCERTAIN', visible_product_name: null, visible_product_number: null,
        page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false, attribute_visibility: 'UNCERTAIN',
        visible_attribute_value: null, attribute_location: null, attribute_bbox: null, value_state: 'UNREADABLE', absence_evidence: null, availability_shown: 'UNKNOWN', out_of_stock_shown: false, out_of_stock_text: null,
        other_values_that_could_be_confused: [], observations: 'mock provider — no visual analysis performed',
      })),
      layout_changed: null, legitimate_value_change: null, same_product_across_shots: 'UNCERTAIN',
      screenshot_comparison_summary: 'Mock vision provider: no analysis performed.', model_confidence: 'LOW', verdict: 'INCONCLUSIVE', analysed: false,
    };
  }
}

/** Downscale guard: Anthropic image limit is ~5MB per image; full-page MM-DE JPEGs are ~1MB. */
export const MAX_IMAGE_BYTES = 4_500_000;

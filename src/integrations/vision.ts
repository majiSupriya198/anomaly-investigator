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

export interface VisionProvider { name: string; compare(req: VisionRequest): Promise<VisionResult> }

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

  async compare(req: VisionRequest): Promise<VisionResult> {
    const content: Anthropic.ContentBlockParam[] = promptParts(req).map((p) => p.kind === 'text'
      ? { type: 'text', text: p.text }
      : { type: 'image', source: { type: 'base64', media_type: p.mediaType as 'image/jpeg', data: p.data.toString('base64') } });
    const msg = await this.client.messages.create({
      model: this.model, max_tokens: 4000, system: SYSTEM,
      tools: [TOOL], tool_choice: { type: 'tool', name: TOOL.name },
      messages: [{ role: 'user', content }],
    });
    const block = msg.content.find((b) => b.type === 'tool_use');
    if (!block || block.type !== 'tool_use') throw new Error('Vision model returned no structured result');
    return block.input as VisionResult;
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

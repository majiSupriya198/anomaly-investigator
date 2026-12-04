// Vision provider interface + Claude implementation (forced tool use → structured JSON).
import Anthropic from '@anthropic-ai/sdk';

export type ShotRole = 'A_previous_success' | 'B_first_anomaly' | 'C_latest';

export interface VisionShotInput { role: ShotRole; url: string; crawledAt?: string; extractedValue?: unknown; image?: { data: Buffer; mediaType: string } }
export interface VisionRequest {
  retailer: string; attribute: string; productNo?: string; productName?: string;
  shots: VisionShotInput[];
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
}

export interface VisionProvider { name: string; compare(req: VisionRequest): Promise<VisionResult> }

const SHOT_SCHEMA = {
  type: 'object',
  properties: {
    role: { type: 'string', enum: ['A_previous_success', 'B_first_anomaly', 'C_latest'] },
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
    out_of_stock_shown: { type: 'boolean' },
    out_of_stock_text: { type: ['string', 'null'] },
    other_values_that_could_be_confused: { type: 'array', items: { type: 'string' } },
    observations: { type: 'string' },
  },
  required: ['role', 'available', 'product_identity', 'page_loading_status', 'website_error', 'overlay_hides_attribute',
    'attribute_visibility', 'visible_attribute_value', 'out_of_stock_shown', 'other_values_that_could_be_confused', 'observations'],
};

const TOOL = {
  name: 'report_screenshot_comparison',
  description: 'Report what each screenshot shows about the affected attribute of the hero product.',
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

const SYSTEM = `You are a meticulous ecommerce QA engineer comparing retailer product-page screenshots taken by a crawler.
Focus ONLY on the affected attribute of the hero (main) product. Ignore unrelated visual differences.
Rules:
- Report values exactly as rendered on the page; never infer or invent a value you cannot read.
- The hero product's price is in the main buy box. Loyalty points (e.g. "+795"), instalment/financing amounts, strike-through "was" prices, shipping costs, and prices of related/recommended/accessory products are NOT the hero price — list them under other_values_that_could_be_confused.
- Flag spinners, skeletons, blank areas, cookie/consent overlays, CAPTCHAs, "access denied" or HTTP error pages.
- Flag explicit out-of-stock / unavailable messaging and quote it.
- If a screenshot is missing, unreadable, or truncated before the buy box, mark attribute_visibility UNCERTAIN and set verdict INCONCLUSIVE if that prevents a conclusion.
- The "extracted value" given for each screenshot is what the crawler stored; judge it against the page, do not trust it.`;

export class ClaudeVisionProvider implements VisionProvider {
  name: string;
  private client: Anthropic;
  constructor(private model = process.env.VISION_MODEL ?? 'claude-opus-5-5') {
    this.name = `claude:${model}`;
    this.client = new Anthropic({ baseURL: process.env.ANTHROPIC_BASE_URL || undefined, apiKey: process.env.ANTHROPIC_API_KEY || undefined, maxRetries: 3 });
  }

  async compare(req: VisionRequest): Promise<VisionResult> {
    const content: Anthropic.ContentBlockParam[] = [{
      type: 'text',
      text: `Retailer: ${req.retailer}\nAffected attribute: ${req.attribute}\nExpected product: ${req.productName ?? '?'} (productNo ${req.productNo ?? '?'})\n` +
        `You will receive up to three screenshots in order. Report one entry in "shots" per role listed below, including roles whose screenshot is unavailable (available=false).`,
    }];
    for (const s of req.shots) {
      content.push({ type: 'text', text: `--- ${s.role} | crawled ${s.crawledAt ?? '?'} | crawler extracted value: ${JSON.stringify(s.extractedValue ?? null)} | ${s.image ? 'image follows' : 'NO SCREENSHOT AVAILABLE'}` });
      if (s.image) content.push({ type: 'image', source: { type: 'base64', media_type: s.image.mediaType as 'image/jpeg', data: s.image.data.toString('base64') } });
    }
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
        role: s.role, available: !!s.image, product_identity: 'UNCERTAIN', visible_product_name: null, visible_product_number: null,
        page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false, attribute_visibility: 'UNCERTAIN',
        visible_attribute_value: null, attribute_location: null, attribute_bbox: null, out_of_stock_shown: false, out_of_stock_text: null,
        other_values_that_could_be_confused: [], observations: 'mock provider — no visual analysis performed',
      })),
      layout_changed: null, legitimate_value_change: null, same_product_across_shots: 'UNCERTAIN',
      screenshot_comparison_summary: 'Mock vision provider: no analysis performed.', model_confidence: 'LOW', verdict: 'INCONCLUSIVE',
    };
  }
}

/** Downscale guard: Anthropic image limit is ~5MB per image; full-page MM-DE JPEGs are ~1MB. */
export const MAX_IMAGE_BYTES = 4_500_000;

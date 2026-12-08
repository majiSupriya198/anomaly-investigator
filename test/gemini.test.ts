import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiVisionProvider, parseGeminiResponse, toGeminiSchema } from '../src/integrations/geminiVision.js';
import { chooseVisionProvider, createVisionProvider } from '../src/integrations/visionFactory.js';
import type { VisionRequest, VisionResult } from '../src/integrations/vision.js';

const KEY = 'test-key-not-real-123';
const result: VisionResult = {
  shots: [{
    role: 'anomaly_date', available: true, product_identity: 'MATCH', visible_product_name: 'X', visible_product_number: '123',
    page_loading_status: 'FULLY_LOADED', website_error: 'NONE', overlay_hides_attribute: false, attribute_visibility: 'VISIBLE',
    visible_attribute_value: '114,99 €', attribute_location: 'buy box', attribute_bbox: null, value_state: 'DISPLAYED', absence_evidence: null,
    availability_shown: 'IN_STOCK', out_of_stock_shown: false, out_of_stock_text: null, other_values_that_could_be_confused: ['+795'], observations: 'ok',
  }],
  layout_changed: false, legitimate_value_change: null, same_product_across_shots: 'YES', screenshot_comparison_summary: 's', model_confidence: 'HIGH', verdict: 'CONCLUSIVE',
};
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const geminiOk = (r: unknown) => ok({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(r) }] } }] });
const req: VisionRequest = {
  retailer: 'Media-Markt-DE', attribute: 'extract.price', attributeLabel: 'price', productNo: '123', productName: 'X',
  shots: [
    { role: 'anomaly_date', url: 'u1', crawledAt: '2026-11-30', extractedValue: '999', image: { data: Buffer.from('jpegbytes'), mediaType: 'image/jpeg' } },
    { role: 'C_latest', url: 'u2' },
  ],
};

afterEach(() => vi.unstubAllGlobals());

describe('toGeminiSchema', () => {
  it('converts nullable unions, enums, arrays and required', () => {
    const g = toGeminiSchema({ type: 'object', properties: { a: { type: ['string', 'null'] }, b: { type: 'string', enum: ['X', 'Y'] }, c: { type: ['array', 'null'], items: { type: 'number' }, minItems: 4, maxItems: 4 } }, required: ['a'] });
    expect(g).toEqual({ type: 'OBJECT', required: ['a'], properties: { a: { type: 'STRING', nullable: true }, b: { type: 'STRING', enum: ['X', 'Y'] }, c: { type: 'ARRAY', nullable: true, items: { type: 'NUMBER' }, minItems: 4, maxItems: 4 } } });
  });
});

describe('GeminiVisionProvider', () => {
  it('sends the key in a header (never the URL), the image inline, the schema, and reads blind', async () => {
    const fetch = vi.fn().mockResolvedValue(geminiOk(result));
    vi.stubGlobal('fetch', fetch);
    const out = await new GeminiVisionProvider({ apiKey: KEY, model: 'gemini-test' }).compare(req);
    expect(out.verdict).toBe('CONCLUSIVE');
    expect(out.analysed).toBeUndefined();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
    expect(String(url)).not.toContain(KEY);
    expect(init.headers['x-goog-api-key']).toBe(KEY);
    const body = JSON.parse(init.body);
    const parts = body.contents[0].parts;
    expect(parts.find((p: any) => p.inline_data)?.inline_data).toEqual({ mime_type: 'image/jpeg', data: Buffer.from('jpegbytes').toString('base64') });
    expect(parts.some((p: any) => p.text?.includes('anomaly_date (PRIMARY)'))).toBe(true);
    expect(parts.some((p: any) => p.text?.includes('C_latest (context only)') && p.text.includes('NO SCREENSHOT AVAILABLE'))).toBe(true);
    expect(JSON.stringify(parts)).not.toContain('999'); // the crawler's value is never sent
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.responseSchema.properties.shots.type).toBe('ARRAY');
    expect(body.systemInstruction.parts[0].text).toContain('PRIMARY screenshot');
  });

  it('retries on 429/503 and then succeeds', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 429 }))
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(geminiOk(result));
    vi.stubGlobal('fetch', fetch);
    await new GeminiVisionProvider({ apiKey: KEY, retryDelayMs: 1 }).compare(req);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not retry a rejected key, and never leaks the key in the error', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: `API key ${KEY} not valid` } }), { status: 400 }));
    vi.stubGlobal('fetch', fetch);
    const err = await new GeminiVisionProvider({ apiKey: KEY, retryDelayMs: 1 }).compare(req).then(() => new Error("expected failure"), (e: Error) => e);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(err.message).toContain('HTTP 400');
    expect(err.message).not.toContain(KEY);
  });

  it('connection check reads model metadata without generating', async () => {
    const fetch = vi.fn().mockResolvedValue(ok({ name: 'models/gemini-test', displayName: 'Gemini Test', inputTokenLimit: 1000 }));
    vi.stubGlobal('fetch', fetch);
    const r = await new GeminiVisionProvider({ apiKey: KEY, model: 'gemini-test' }).check();
    expect(r).toMatchObject({ ok: true, status: 200, displayName: 'Gemini Test' });
    expect(fetch.mock.calls[0]![0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test');
    expect(fetch.mock.calls[0]![1].method).toBeUndefined();
  });
});

describe('probe', () => {
  it('reports a model that has metadata but cannot generate', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: `models/gemini-old is no longer available (key ${KEY})` } }), { status: 404 })));
    const r = await new GeminiVisionProvider({ apiKey: KEY, model: 'gemini-old' }).probe();
    expect(r.ok).toBe(false);
    expect(r.status).toBe(404);
    expect(r.message).not.toContain(KEY);
  });
});

describe('parseGeminiResponse', () => {
  it('ignores thought parts and rejects unusable output', () => {
    expect(parseGeminiResponse({ candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: JSON.stringify(result) }] } }] }).verdict).toBe('CONCLUSIVE');
    expect(() => parseGeminiResponse({ promptFeedback: { blockReason: 'SAFETY' } })).toThrow(/blocked/);
    expect(() => parseGeminiResponse({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"shots":[' }] } }] })).toThrow(/invalid JSON.*MAX_TOKENS/);
    expect(() => parseGeminiResponse({ candidates: [{ content: { parts: [{ text: '{"verdict":"CONCLUSIVE"}' }] } }] })).toThrow(/shots/);
  });
});

describe('provider selection', () => {
  it('honours VISION_PROVIDER, else picks by available key', () => {
    expect(chooseVisionProvider({}).choice).toBe('mock');
    expect(chooseVisionProvider({ GEMINI_API_KEY: 'k' }).choice).toBe('gemini');
    expect(chooseVisionProvider({ GEMINI_API_KEY: 'k', ANTHROPIC_API_KEY: 'a' }).choice).toBe('anthropic');
    expect(chooseVisionProvider({ VISION_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', ANTHROPIC_API_KEY: 'a' }).choice).toBe('gemini');
    expect(() => chooseVisionProvider({ VISION_PROVIDER: 'gemini' })).toThrow(/GEMINI_API_KEY/);
    expect(() => chooseVisionProvider({ VISION_PROVIDER: 'openai' })).toThrow(/must be/);
    expect(createVisionProvider({ VISION_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', GEMINI_MODEL: 'gemini-x' }).name).toBe('gemini:gemini-x');
  });
});

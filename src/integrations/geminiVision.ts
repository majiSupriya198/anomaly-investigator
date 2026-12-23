// Gemini implementation of the vision provider (Google AI Studio / Generative Language API, REST).
// Same prompt, same blind reading and same output schema as the Claude provider: only the transport differs.
// The API key travels in the x-goog-api-key header only — never in the URL, logs or error messages.
import { CLAIM_SYSTEM, CLAIM_TOOL, claimParts, promptParts, SYSTEM, TOOL, type ClaimCheck, type ClaimRequest, type PromptPart, type VisionProvider, type VisionRequest, type VisionResult } from './vision.js';

export const GEMINI_DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_DEFAULT_MODEL = 'gemini-pro-latest';
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

type JsonSchema = { type?: string | string[]; enum?: string[]; items?: JsonSchema; properties?: Record<string, JsonSchema>; required?: string[]; minItems?: number; maxItems?: number };
type GeminiSchema = { type: string; nullable?: boolean; enum?: string[]; items?: GeminiSchema; properties?: Record<string, GeminiSchema>; required?: string[]; minItems?: number; maxItems?: number };

/** JSON Schema (as used for the Claude tool) → Gemini responseSchema (OpenAPI subset: upper-case types, `nullable`). */
export function toGeminiSchema(s: JsonSchema): GeminiSchema {
  const types = Array.isArray(s.type) ? s.type : [s.type ?? 'string'];
  const nonNull = types.filter((t) => t !== 'null');
  if (nonNull.length !== 1) throw new Error(`Unsupported schema type ${JSON.stringify(s.type)}`);
  const out: GeminiSchema = { type: nonNull[0]!.toUpperCase() };
  if (types.includes('null')) out.nullable = true;
  if (s.enum) out.enum = s.enum;
  if (s.items) out.items = toGeminiSchema(s.items);
  if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
  if (s.required) out.required = s.required;
  if (s.minItems !== undefined) out.minItems = s.minItems;
  if (s.maxItems !== undefined) out.maxItems = s.maxItems;
  return out;
}

export interface GeminiOptions { apiKey?: string; model?: string; baseUrl?: string; maxRetries?: number; timeoutMs?: number; retryDelayMs?: number }

export class GeminiVisionProvider implements VisionProvider {
  name: string;
  private apiKey: string;
  private model: string;
  private base: string;
  private maxRetries: number;
  private timeoutMs: number;
  private retryDelayMs: number;

  constructor(o: GeminiOptions = {}) {
    this.apiKey = o.apiKey ?? process.env.GEMINI_API_KEY ?? '';
    if (!this.apiKey) throw new Error('GEMINI_API_KEY is not set');
    this.model = o.model ?? (process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL);
    this.base = (o.baseUrl ?? (process.env.GEMINI_BASE_URL || GEMINI_DEFAULT_BASE)).replace(/\/+$/, '');
    this.maxRetries = o.maxRetries ?? 3;
    this.timeoutMs = o.timeoutMs ?? 180_000;
    this.retryDelayMs = o.retryDelayMs ?? 1000;
    this.name = `gemini:${this.model}`;
  }

  private headers() { return { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey }; }

  /** Cheap connection check: fetches the model's metadata (no tokens billed). Never returns the key. */
  async check(): Promise<{ ok: boolean; status: number; model: string; displayName?: string; inputTokenLimit?: number; message?: string }> {
    const res = await fetch(`${this.base}/models/${encodeURIComponent(this.model)}`, { headers: this.headers(), signal: AbortSignal.timeout(30_000) });
    const body = await res.json().catch(() => ({})) as { displayName?: string; inputTokenLimit?: number; error?: { message?: string } };
    return { ok: res.ok, status: res.status, model: this.model, displayName: body.displayName, inputTokenLimit: body.inputTokenLimit, message: res.ok ? undefined : this.redact(body.error?.message ?? res.statusText) };
  }

  /**
   * Tiny real generation (a few tokens). Metadata alone isn't enough: Google keeps metadata for models that are
   * retired for new users, so generateContent can still return 404.
   */
  async probe(): Promise<{ ok: boolean; status: number; message?: string }> {
    const res = await fetch(`${this.base}/models/${encodeURIComponent(this.model)}:generateContent`, {
      method: 'POST', headers: this.headers(), signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }], generationConfig: { temperature: 0, maxOutputTokens: 256 } }),
    });
    if (res.ok) return { ok: true, status: res.status };
    const body = await res.json().catch(() => ({})) as { error?: { message?: string } };
    return { ok: false, status: res.status, message: this.redact(body.error?.message ?? res.statusText) };
  }

  /** Model ids this key can call with generateContent (for picking GEMINI_MODEL). */
  async listModels(): Promise<string[]> {
    const res = await fetch(`${this.base}/models?pageSize=200`, { headers: this.headers(), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Gemini model list failed: HTTP ${res.status}`);
    const body = await res.json() as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
    return (body.models ?? []).filter((m) => m.supportedGenerationMethods?.includes('generateContent')).map((m) => m.name.replace(/^models\//, ''));
  }

  buildBody(req: VisionRequest) { return this.body(SYSTEM, TOOL.input_schema as JsonSchema, promptParts(req)); }

  private body(system: string, schema: JsonSchema, prompt: PromptPart[]) {
    const parts = prompt.map((p) => p.kind === 'text' ? { text: p.text } : { inline_data: { mime_type: p.mediaType, data: p.data.toString('base64') } });
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0, maxOutputTokens: 16_384, responseMimeType: 'application/json', responseSchema: toGeminiSchema(schema) },
    };
  }

  async compare(req: VisionRequest): Promise<VisionResult> { return parseGeminiResponse(await this.generate(this.buildBody(req))); }

  async checkClaim(req: ClaimRequest): Promise<ClaimCheck> {
    const out = geminiJson<ClaimCheck>(await this.generate(this.body(CLAIM_SYSTEM, CLAIM_TOOL.input_schema as JsonSchema, claimParts(req))));
    if (!out.claimed_text_visible || !out.text_role) throw new Error('Gemini claim check has no usable result');
    return out;
  }

  private async generate(payload: unknown): Promise<unknown> {
    const url = `${this.base}/models/${encodeURIComponent(this.model)}:generateContent`;
    const body = JSON.stringify(payload);
    let lastErr = '';
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.retryDelayMs * 2 ** (attempt - 1)));
      let res: Response;
      try { res = await fetch(url, { method: 'POST', headers: this.headers(), body, signal: AbortSignal.timeout(this.timeoutMs) }); }
      catch (e) { lastErr = `network error: ${this.redact((e as Error).message)}`; continue; }
      if (res.ok) return res.json();
      const err = await res.json().catch(() => ({})) as { error?: { message?: string } };
      lastErr = `HTTP ${res.status}${err.error?.message ? ` — ${this.redact(err.error.message)}` : ''}`;
      if (!RETRY_STATUS.has(res.status)) break;
    }
    throw new Error(`Gemini vision call failed (${this.model}): ${lastErr}`);
  }

  private redact(s: string) { return this.apiKey ? s.split(this.apiKey).join('[redacted]') : s; }
}

/** The JSON object in a Gemini generateContent response. Throws when the model returned no usable JSON. */
function geminiJson<T>(json: unknown): T {
  const r = json as { candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[]; promptFeedback?: { blockReason?: string } };
  if (r.promptFeedback?.blockReason) throw new Error(`Gemini blocked the request: ${r.promptFeedback.blockReason}`);
  const c = r.candidates?.[0];
  if (!c) throw new Error('Gemini returned no candidates');
  const text = (c.content?.parts ?? []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  if (!text) throw new Error(`Gemini returned no text (finishReason ${c.finishReason ?? '?'})`);
  try { return JSON.parse(text) as T; }
  catch { throw new Error(`Gemini returned invalid JSON (finishReason ${c.finishReason ?? '?'})`); }
}

/** Gemini generateContent response → VisionResult. */
export function parseGeminiResponse(json: unknown): VisionResult {
  const out = geminiJson<VisionResult>(json);
  if (!Array.isArray(out.shots)) throw new Error('Gemini result has no "shots" array');
  if (out.verdict !== 'CONCLUSIVE' && out.verdict !== 'INCONCLUSIVE') throw new Error('Gemini result has no valid verdict');
  delete out.analysed; // a real model looked at the screenshots
  return out;
}

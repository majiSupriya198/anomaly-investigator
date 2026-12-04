// Root Cause Analysis + Classification: deterministic price decision table (core/rules/price.ts). No model call.
import { decidePrice, type Decision } from '../core/rules/price.js';
import { retailerConfig } from '../core/config/retailers.js';
import type { SampleContext } from './investigation.js';
import type { HistoryFindings } from './history.js';
import type { ScreenshotFindings } from './screenshots.js';
import type { ProductIdFindings } from './productId.js';
import { runAgent } from './envelope.js';

export function rootCauseAgent(ctx: SampleContext, h: HistoryFindings | null, s: ScreenshotFindings | null, p: ProductIdFindings | null) {
  const input = {
    extractedAtDetection: h?.screenshots.B.value ?? ctx.evidence.attribute_value ?? null,
    extractedLatest: h?.screenshots.C?.value,
    productIdentity: p?.combined ?? 'UNCERTAIN',
    history: h?.stats ?? null,
    vision: s?.vision ?? null,
    retailerAllowsMissingPriceWhenOOS: retailerConfig(ctx.anomaly.retailer).allowMissingPriceWhenOOS,
  } as const;
  return runAgent<typeof input, Decision>('root_cause', input, async () => {
    const d = decidePrice({ ...input });
    return { status: 'OK', data: d };
  });
}

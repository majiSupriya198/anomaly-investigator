// Screenshot Comparison Agent: fetches screenshots A/B/C, crops the hero area and asks the vision provider for structured findings.
// The model only reports what it sees; it never classifies.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fetchImage } from '../integrations/gcs.js';
import { heroCrop } from '../integrations/image.js';
import type { VisionProvider, VisionResult, VisionShotInput, ShotRole } from '../integrations/vision.js';
import { retailerConfig } from '../core/config/retailers.js';
import type { SampleContext } from './investigation.js';
import type { HistoryFindings } from './history.js';
import { runAgent } from './envelope.js';

export interface ScreenshotFindings {
  provider: string;
  shots: { role: ShotRole; url: string | null; ts: string | null; extracted: unknown; http_status: number | null; crop_file: string | null; crop: { width: number; height: number; srcWidth: number; srcHeight: number } | null }[];
  vision: VisionResult;
}

export function screenshotAgent(vision: VisionProvider, ctx: SampleContext, shots: HistoryFindings['screenshots'], cropDir: string) {
  return runAgent('screenshot_comparison', { sampleKey: ctx.sampleKey, shots }, async ({ notes }) => {
    await mkdir(cropDir, { recursive: true });
    const inputs: VisionShotInput[] = [];
    const meta: ScreenshotFindings['shots'] = [];
    for (const [role, s] of [['A_previous_success', shots.A], ['B_first_anomaly', shots.B], ['C_latest', shots.C]] as const) {
      let image, status: number | null = null, cropFile: string | null = null, crop = null;
      if (s?.url) {
        const img = await fetchImage(s.url);
        status = img.status;
        if (img.data) {
          const c = await heroCrop(img.data, retailerConfig(ctx.anomaly.retailer).heroCropPx);
          image = { data: c.data, mediaType: c.mediaType };
          cropFile = path.join(cropDir, `${role}.jpg`);
          crop = c.crop;
          await writeFile(cropFile, c.data);
        } else notes.push(`${role}: screenshot HTTP ${img.status}`);
      } else notes.push(`${role}: no screenshot`);
      inputs.push({ role, url: s?.url ?? '', crawledAt: s?.ts ?? undefined, extractedValue: s?.value ?? null, image });
      meta.push({ role, url: s?.url ?? null, ts: s?.ts ?? null, extracted: s?.value ?? null, http_status: status, crop_file: cropFile, crop });
    }
    const v = await vision.compare({ retailer: ctx.anomaly.retailer, attribute: ctx.attribute, productNo: ctx.docs?.productNo, productName: ctx.docs?.name, shots: inputs });
    if (vision.name === 'mock') notes.push('Mock vision provider: no visual analysis performed (set ANTHROPIC_API_KEY to enable).');
    const data: ScreenshotFindings = { provider: vision.name, shots: meta, vision: v };
    return { status: v.verdict === 'CONCLUSIVE' ? 'OK' : 'INCONCLUSIVE', data };
  });
}

// Screenshot Agent: fetches the ANOMALY-DATE screenshot (primary) plus A (last success) and C (latest) as context, crops the
// hero area and asks the vision provider what is displayed. The model reads the page blind (it is not told the crawler's
// value) and never classifies; the comparison happens in core/rules/decide.ts.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fetchImage } from '../integrations/gcs.js';
import { blankTail, heroCrop, pageTiles } from '../integrations/image.js';
import type { VisionProvider, VisionResult, VisionShotInput, ShotRole } from '../integrations/vision.js';
import { retailerConfig } from '../core/config/retailers.js';
import { attributeSpec } from '../core/compare/values.js';
import { guidanceFor } from '../core/config/guidance.js';
import type { SampleContext } from './investigation.js';
import type { HistoryFindings, ShotRef } from './history.js';
import { runAgent } from './envelope.js';

export interface ScreenshotFindings {
  provider: string;
  shots: { role: ShotRole; url: string | null; ts: string | null; extracted: unknown; http_status: number | null; crop_file: string | null; /** Every image sent to the model for this shot, top to bottom. */ crop_files?: string[]; crop: { width: number; height: number; srcWidth: number; srcHeight: number } | null }[];
  vision: VisionResult;
  /** Full-page attributes: whether the tiles sent to the model reach the bottom of the page. */
  coverage?: 'full' | 'partial' | null;
  /** Share of the page below the last visible content that is blank (full-page attributes). */
  blank_tail?: number | null;
}

export function screenshotAgent(vision: VisionProvider, ctx: SampleContext, primary: ShotRef | null, context: Pick<HistoryFindings['screenshots'], 'A' | 'C'>, cropDir: string) {
  const shots = { anomaly_date: primary, A: context.A, C: context.C };
  return runAgent('screenshot_comparison', { sampleKey: ctx.sampleKey, shots }, async ({ notes }) => {
    await mkdir(cropDir, { recursive: true });
    const inputs: VisionShotInput[] = [];
    const meta: ScreenshotFindings['shots'] = [];
    // A or C on the anomaly date itself would only repeat the primary screenshot.
    const dup = (r: ShotRef | null) => !!r?.url && r.url === primary?.url;
    const spec = attributeSpec(ctx.attribute);
    const full = spec?.region === 'full';
    let coverage: ScreenshotFindings['coverage'] = null, blank: number | null = null;
    // Full-page attributes: the anomaly-date page only, as tiles (A/C crawls add tokens but no evidence for these fields).
    const roles = full ? [['anomaly_date', primary]] as const : [['anomaly_date', primary], ['A_previous_success', dup(shots.A) ? null : shots.A], ['C_latest', dup(shots.C) ? null : shots.C]] as const;
    for (const [role, s] of roles) {
      let image, images, status: number | null = null, cropFile: string | null = null, crop = null;
      const cropFiles: string[] = [];
      if (s?.url) {
        const img = await fetchImage(s.url);
        status = img.status;
        if (img.data && full && role === 'anomaly_date') {
          const t = await pageTiles(img.data);
          images = t.tiles.map((d) => ({ data: d, mediaType: 'image/jpeg' }));
          image = images[0];
          coverage = t.coverage;
          blank = await blankTail(img.data);
          if (blank >= 0.35) notes.push(`${Math.round(blank * 100)}% of the screenshot is blank below the last content: the page probably didn't finish rendering.`);
          cropFile = path.join(cropDir, `${role}.jpg`);
          crop = { width: t.srcWidth, height: Math.min(t.srcHeight, t.tiles.length * 2200), srcWidth: t.srcWidth, srcHeight: t.srcHeight };
          await writeFile(cropFile, t.tiles[0]!); cropFiles.push(cropFile);
          for (let i = 1; i < t.tiles.length; i++) { const f = path.join(cropDir, `${role}_${i + 1}.jpg`); await writeFile(f, t.tiles[i]!); cropFiles.push(f); }
          if (t.coverage === 'partial') notes.push(`The page is ${t.srcHeight}px tall; the model saw the top ${t.tiles.length * 2200}px only.`);
        } else if (img.data) {
          const c = await heroCrop(img.data, retailerConfig(ctx.anomaly.retailer).heroCropPx);
          image = { data: c.data, mediaType: c.mediaType };
          cropFile = path.join(cropDir, `${role}.jpg`);
          crop = c.crop;
          await writeFile(cropFile, c.data); cropFiles.push(cropFile);
        } else notes.push(`${role}: screenshot HTTP ${img.status}`);
      } else notes.push(`${role}: no screenshot`);
      inputs.push({ role, url: s?.url ?? '', crawledAt: s?.ts ?? undefined, image, images, coverage: images ? coverage ?? undefined : undefined });
      meta.push({ role, url: s?.url ?? null, ts: s?.ts ?? null, extracted: s?.value ?? null, http_status: status, crop_file: cropFile, crop_files: cropFiles, crop });
    }
    if (!primary?.url || !inputs[0]?.image) {
      const why = !primary?.url ? 'No anomaly-date screenshot' : `The anomaly-date screenshot could not be downloaded (HTTP ${meta[0]?.http_status ?? '?'})`;
      notes.push(`${why}: nothing to compare the extracted value with, so the vision model was not called.`);
      const none: VisionResult = { shots: [], layout_changed: null, legitimate_value_change: null, same_product_across_shots: 'UNCERTAIN', screenshot_comparison_summary: `${why}.`, model_confidence: 'LOW', verdict: 'INCONCLUSIVE', analysed: false };
      return { status: 'INCONCLUSIVE', data: { provider: vision.name, shots: meta, vision: none, coverage } };
    }
    const guidance = guidanceFor(ctx.attribute).map((g) => g.text);
    const v = await vision.compare({ retailer: ctx.anomaly.retailer, attribute: ctx.attribute, attributeLabel: spec?.label, attributeHint: spec?.visionHint, guidance, productNo: ctx.productNo ?? undefined, productName: ctx.docs?.name, shots: inputs });
    if (vision.name === 'mock') notes.push('Mock vision provider: no visual analysis performed (set GEMINI_API_KEY or ANTHROPIC_API_KEY to enable).');
    const data: ScreenshotFindings = { provider: vision.name, shots: meta, vision: v, coverage, blank_tail: blank };
    return { status: v.verdict === 'CONCLUSIVE' ? 'OK' : 'INCONCLUSIVE', data };
  });
}

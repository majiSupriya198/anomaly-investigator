// Product Identification Agent: combines docs_json (metadata vs extract productNo) with what the vision model read on screenshot B.
// Any mismatch or ambiguity is reported, never guessed through.
import type { SampleContext } from './investigation.js';
import type { ScreenshotFindings } from './screenshots.js';
import { runAgent } from './envelope.js';

export type Identity = 'MATCH' | 'MISMATCH' | 'UNCERTAIN';
export interface ProductIdFindings {
  productNo: string | null; productName: string | null; productUrl: string | null; variant: string | null;
  docs_json: Identity; vision_B: Identity; vision_number_read: string | null; across_shots: string; combined: Identity;
}

const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

export function productIdAgent(ctx: SampleContext, shots: ScreenshotFindings | null) {
  return runAgent('product_identification', { sampleKey: ctx.sampleKey, productNo: ctx.docs?.productNo }, async ({ notes }) => {
    const d = ctx.docs;
    const docsId: Identity = !d ? 'UNCERTAIN' : !d.productNo || !d.extractProductNo ? 'UNCERTAIN' : d.productNo === d.extractProductNo ? 'MATCH' : 'MISMATCH';
    if (docsId === 'MISMATCH') notes.push(`docs_json metadata.productNo ${d!.productNo} ≠ extract.productNo ${d!.extractProductNo}`);
    const B = shots?.vision.shots.find((s) => s.role === 'B_first_anomaly');
    let visionId: Identity = B?.product_identity ?? 'UNCERTAIN';
    const read = B?.visible_product_number ?? null;
    // Deterministic cross-check of the number the model read against docs_json.
    if (read && d?.productNo) {
      if (digits(read) === digits(d.productNo)) visionId = visionId === 'MISMATCH' ? 'UNCERTAIN' : 'MATCH';
      else { notes.push(`Vision read product number ${read}, docs_json says ${d.productNo}.`); visionId = 'MISMATCH'; }
    }
    const across = shots?.vision.same_product_across_shots ?? 'UNCERTAIN';
    const combined: Identity = docsId === 'MISMATCH' || visionId === 'MISMATCH' || across === 'NO' ? 'MISMATCH' : docsId === 'MATCH' && visionId === 'MATCH' ? 'MATCH' : 'UNCERTAIN';
    if (combined === 'UNCERTAIN') notes.push('Identity not confirmed on the screenshot.');
    const data: ProductIdFindings = { productNo: d?.productNo ?? null, productName: d?.name ?? null, productUrl: d?.productUrl ?? null, variant: d?.variant ?? null,
      docs_json: docsId, vision_B: visionId, vision_number_read: read, across_shots: across, combined };
    return { status: combined === 'MATCH' ? 'OK' : 'INCONCLUSIVE', data };
  });
}

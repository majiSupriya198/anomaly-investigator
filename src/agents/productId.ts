// Product Identification Agent: docs_json (metadata vs extract), the product URL, the archived page (second stage) and
// what the vision model read on the anomaly-date screenshot. A mismatch there or in docs_json blocks; screenshots A/C showing
// another product (redirect, relisting) are reported but do not block, because they are not the crawl being judged.
import type { SampleContext } from './investigation.js';
import type { ScreenshotFindings } from './screenshots.js';
import type { PageEvidence } from '../core/evidence/page.js';
import { isHashId } from '../integrations/gcs.js';
import { runAgent } from './envelope.js';

export type Identity = 'MATCH' | 'MISMATCH' | 'UNCERTAIN';
export interface ProductIdFindings {
  productNo: string | null; productName: string | null; productUrl: string | null; variant: string | null;
  docs_json: Identity; url_contains_product_no: boolean | null; archived_page: Identity;
  vision_B: Identity; vision_number_read: string | null; across_shots: string;
  combined: Identity; vision_confirmed: boolean; basis: string[];
}

const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

export function identify(ctx: SampleContext, shots: ScreenshotFindings | null, page: PageEvidence | null = null): { data: ProductIdFindings; notes: string[] } {
  const notes: string[] = [], basis: string[] = [];
  const d = ctx.docs, pn = ctx.productNo;
  // For extract.productNo anomalies the extracted product number is the value under test, so it can't confirm identity.
  const comparable = ctx.attribute !== 'extract.productNo' && !!d?.productNo && !!d?.extractProductNo && !isHashId(d.productNo);
  const docsId: Identity = !comparable ? 'UNCERTAIN' : d!.productNo === d!.extractProductNo ? 'MATCH' : 'MISMATCH';
  if (docsId === 'MISMATCH') notes.push(`docs_json metadata.productNo ${d!.productNo} ≠ extract.productNo ${d!.extractProductNo}`);
  if (docsId === 'MATCH') basis.push('docs_json metadata and extract agree on productNo');
  const urlHas = pn && d?.productUrl ? d.productUrl.includes(pn) : null;
  if (urlHas) basis.push(`product number ${pn} is in the crawled product URL`);
  const pageId: Identity = !page || page.page_state !== 'OK' || page.product_number_in_page === null ? 'UNCERTAIN' : page.product_number_in_page ? 'MATCH' : 'UNCERTAIN';
  if (pageId === 'MATCH') basis.push('product number appears in the archived page');

  const B = shots?.vision.shots.find((s) => s.role === 'anomaly_date');
  let visionId: Identity = B?.product_identity ?? 'UNCERTAIN';
  const read = B?.visible_product_number ?? null;
  if (read && pn) {
    if (digits(read) === digits(pn)) visionId = visionId === 'MISMATCH' ? 'UNCERTAIN' : 'MATCH';
    else { notes.push(`Vision read product number ${read}, expected ${pn}.`); visionId = 'MISMATCH'; }
  }
  if (visionId === 'MATCH') basis.push('confirmed on the anomaly-date screenshot');
  const across = shots?.vision.same_product_across_shots ?? 'UNCERTAIN';
  const structured = docsId === 'MATCH' || urlHas === true || pageId === 'MATCH';
  if (across === 'NO') notes.push('Screenshots A/C may show a different product; context only.');
  const combined: Identity = docsId === 'MISMATCH' || visionId === 'MISMATCH' ? 'MISMATCH' : visionId === 'MATCH' || structured ? 'MATCH' : 'UNCERTAIN';
  if (combined === 'UNCERTAIN') notes.push('Identity not established by docs_json, the product URL, the archived page or the screenshot.');
  else if (combined === 'MATCH' && visionId !== 'MATCH') notes.push('Identity established from structured sources; not confirmed on the screenshot.');
  return {
    notes,
    data: { productNo: pn, productName: d?.name ?? null, productUrl: d?.productUrl ?? null, variant: d?.variant ?? null,
      docs_json: docsId, url_contains_product_no: urlHas, archived_page: pageId, vision_B: visionId, vision_number_read: read, across_shots: across,
      combined, vision_confirmed: visionId === 'MATCH', basis },
  };
}

export function productIdAgent(ctx: SampleContext, shots: ScreenshotFindings | null, page: PageEvidence | null = null, agent = 'product_identification') {
  return runAgent(agent, { sampleKey: ctx.sampleKey, productNo: ctx.productNo, page: !!page }, async ({ notes }) => {
    const r = identify(ctx, shots, page);
    notes.push(...r.notes);
    return { status: r.data.combined === 'MATCH' ? 'OK' : 'INCONCLUSIVE', data: r.data };
  });
}

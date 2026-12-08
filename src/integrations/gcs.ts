// GCS evidence access over HTTPS (ef-prod-gather-v2 objects are readable at storage.googleapis.com).
// Layout (verified): storage/<Retailer>/pages/YYYY/MM/DD/<pageType>/{<sha1>.jpg,<sha1>.html,<sha1>.json,docs_<sha1>.json}
import type { DocsJson } from '../core/types.js';
import { cachedGet } from './http.js';

const CRAWL_RE = /^(https:\/\/storage\.googleapis\.com\/[^/]+\/storage\/([^/]+)\/pages\/(\d{4})\/(\d{2})\/(\d{2})\/([^/]+)\/)(?:docs_)?([0-9a-f]{40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|jpeg|json|html)$/i;
// Crawl ids are sha1 for most retailers and UUIDs for some (e.g. Sams-Club-US, verified 2026-12-07).

export interface CrawlRef {
  dir: string; retailer: string; date: string; pageType: string; id: string;
  screenshotUrl: string; docsUrl: string; descriptorUrl: string; archiveUrl: string;
}

export function crawlRefFromUrl(url: string): CrawlRef | null {
  const m = CRAWL_RE.exec(url);
  if (!m) return null;
  const [, dir, retailer, y, mo, d, pageType, id] = m;
  return {
    dir, retailer, date: `${y}-${mo}-${d}`, pageType, id,
    screenshotUrl: `${dir}${id}.jpg`,
    docsUrl: `${dir}docs_${id}.json`,
    descriptorUrl: `${dir}${id}.json`,
    archiveUrl: `${dir}${id}.html`,
  };
}

const str = (v: unknown) => (v === undefined || v === null ? undefined : String(v));

export async function fetchDocsJson(docsUrl: string): Promise<{ status: number; docs: DocsJson | null; raw: unknown }> {
  const res = await cachedGet(docsUrl);
  if (res.status !== 200) return { status: res.status, docs: null, raw: null };
  const raw = JSON.parse(res.body.toString('utf8'));
  const d = Array.isArray(raw) ? raw[0] : raw;
  if (!d || typeof d !== 'object') return { status: res.status, docs: null, raw };
  const md = d.metadata ?? {}, g = d.gather ?? {}, ex = d.extract ?? {}, pa = d.parsed ?? {}, fb = d.feedback ?? {};
  return {
    status: res.status,
    raw,
    docs: {
      docsUrl,
      type: str(d.type),
      retailer: str(md.retailer),
      country: str(md.country),
      productNo: str(md.productNo ?? ex.productNo),
      extractProductNo: str(ex.productNo),
      variant: str(md.variant),
      seedId: str(md.seedId),
      pageType: str(md.pageType),
      productUrl: str(g.url),
      gatherTimestamp: str(g.timestamp),
      extractTimestamp: str(ex.timestamp),
      screenshotUrl: str(g.screenshotURL),
      archiveUrl: str(g.archiveURL),
      descriptorUrl: str(g.descriptorURL),
      name: str(ex.name),
      brand: str(ex.brand),
      extract: ex,
      parsed: pa,
      feedback: fb,
    },
  };
}

export async function fetchImage(url: string): Promise<{ status: number; data?: Buffer; mediaType?: string }> {
  const res = await cachedGet(url);
  if (res.status !== 200) return { status: res.status };
  const mediaType = res.contentType.split(';')[0] || 'image/jpeg';
  // Never hand HTML or XML error bodies to the image decoder or the vision model.
  if (!mediaType.startsWith('image/')) return { status: 415 };
  return { status: 200, data: res.body, mediaType };
}

/** Archived page (HTML) for a crawl, as text. null when unavailable. */
export async function fetchArchiveHtml(url: string): Promise<{ status: number; html: string | null }> {
  const res = await cachedGet(url);
  if (res.status !== 200 || !/html/i.test(res.contentType)) return { status: res.status === 200 ? 415 : res.status, html: null };
  return { status: 200, html: res.body.toString('utf8') };
}

/** 64-hex ids (e.g. Instacart metadata.productNo) are a different identifier scheme from retailer product numbers. */
export const isHashId = (s?: string | null) => !!s && /^[0-9a-f]{64}$/i.test(s);

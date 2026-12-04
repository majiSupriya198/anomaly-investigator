// Daily crawl timeline from GCS. Verified: object id = sha1(`${url}-${retailer}-${variant}`) (variant "null" when absent),
// stored under storage/<retailer>/pages/YYYY/MM/DD/<pageType>/, so the same product keeps the same id every day.
// docs_json values may come from a later re-extraction (extract.timestamp > gather.timestamp); we record both timestamps.
import { createHash } from 'node:crypto';
import { cachedGet } from './http.js';
import { fetchDocsJson } from './gcs.js';

const BASE = 'https://storage.googleapis.com/ef-prod-gather-v2/storage';

export const crawlObjectId = (url: string, retailer: string, variant?: string | null) =>
  createHash('sha1').update(`${url}-${retailer}-${variant ?? 'null'}`).digest('hex');

export interface GcsDay {
  date: string;
  docsUrl: string;
  screenshotUrl: string;
  docsStatus: number;
  gatherTimestamp?: string;
  extractTimestamp?: string;
  reextracted?: boolean;
  extractPrice?: unknown;     // docs_json extract.price (may be re-extracted value)
  parsedPrice?: unknown;
  outOfStock?: unknown;
  productNo?: string;
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

export async function gcsTimeline(opts: { retailer: string; pageType: string; objectId: string; from: string; to: string; concurrency?: number }): Promise<GcsDay[]> {
  const days: string[] = [];
  for (let d = new Date(opts.from + 'T00:00:00Z'); d <= new Date(opts.to + 'T00:00:00Z'); d = new Date(d.getTime() + 86400000)) days.push(d.toISOString().slice(0, 10));
  return pool(days, opts.concurrency ?? 8, async (date) => {
    const dir = `${BASE}/${opts.retailer}/pages/${date.replace(/-/g, '/')}/${opts.pageType}/`;
    const docsUrl = `${dir}docs_${opts.objectId}.json`, screenshotUrl = `${dir}${opts.objectId}.jpg`;
    const { status, docs } = await fetchDocsJson(docsUrl).catch(() => ({ status: 0, docs: null }));
    if (!docs) return { date, docsUrl, screenshotUrl, docsStatus: status };
    return {
      date, docsUrl, screenshotUrl, docsStatus: status,
      gatherTimestamp: docs.gatherTimestamp, extractTimestamp: docs.extractTimestamp,
      reextracted: !!(docs.extractTimestamp && docs.gatherTimestamp && docs.extractTimestamp.slice(0, 10) > docs.gatherTimestamp.slice(0, 10)),
      extractPrice: docs.extract.price ?? null, parsedPrice: docs.parsed.price ?? null, outOfStock: docs.extract.outOfStock ?? null,
      productNo: docs.productNo,
    };
  });
}

export async function screenshotExists(url: string) { return (await cachedGet(url)).status === 200; }

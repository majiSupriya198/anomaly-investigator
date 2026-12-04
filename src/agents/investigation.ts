// Anomaly Investigation Agent: loads the anomaly, the occurrence and one evidence sample from Anomaly Hub (read-only),
// derives the GCS crawl reference from the screenshot URL and parses docs_json.
import type { DocsJson, HubAnomaly, HubEvidence, SampleKey } from '../core/types.js';
import { parseEvidence, screenshotUrlOf, type HubSource } from '../integrations/hub.js';
import { crawlRefFromUrl, fetchDocsJson, type CrawlRef } from '../integrations/gcs.js';
import { runAgent } from './envelope.js';

export interface SampleContext {
  sampleKey: SampleKey;
  anomaly: Pick<HubAnomaly, 'id' | 'retailer' | 'attribute' | 'page_type' | 'issue_type' | 'verdict' | 'review_status' | 'first_seen_at' | 'last_seen_at'>;
  attribute: string;               // normalised, e.g. "extract.price"
  occurrence_at: string;           // ISO with Z (Hub stores UTC without suffix)
  evidence: HubEvidence;
  engineer_sample_label: unknown;  // per-sample label from Hub, if any
  crawl: CrawlRef | null;
  docs: Omit<DocsJson, 'extract' | 'parsed'> | null;
  docs_status: number | null;
  docs_extract_value: unknown;     // value in docs_json now (may be a later re-extraction)
  anchor: string;                  // crawl time of this sample
  checks: { productNo_metadata_vs_extract: boolean | null; docs_reextracted_after_crawl: boolean | null };
}

export const toUtc = (s: string) => new Date(/Z|[+-]\d\d:\d\d$/.test(s) ? s : s + 'Z').toISOString();
export const normAttr = (a: string) => a.replace(/`/g, '');

export function investigationAgent(hub: HubSource, key: SampleKey) {
  return runAgent('anomaly_investigation', key, async ({ notes }) => {
    const a = await hub.getAnomaly(key.anomalyId);
    const occs = await hub.getOccurrences(key.anomalyId);
    const occ = occs.find((o) => o.id === key.occurrenceId);
    if (!occ) throw new Error(`occurrence ${key.occurrenceId} not found on anomaly ${key.anomalyId}`);
    const ev = parseEvidence(occ.evidence_with_reasoning);
    const e = ev[key.evidenceIndex];
    if (!e) throw new Error(`evidence index ${key.evidenceIndex} out of range (occurrence has ${ev.length} samples)`);
    const labels = Array.isArray(occ.sample_classifications) ? occ.sample_classifications : null;

    const shot = screenshotUrlOf(e);
    const crawl = shot ? crawlRefFromUrl(shot) : null;
    if (!crawl) notes.push(`Screenshot URL not in the expected GCS layout: ${shot ?? 'none'}`);
    const docsRes = crawl ? await fetchDocsJson(crawl.docsUrl) : null;
    const d = docsRes?.docs ?? null;
    if (crawl && !d) notes.push(`docs_json unavailable (HTTP ${docsRes?.status}).`);
    const attribute = normAttr(a.attribute);
    const { extract, parsed, ...docs } = d ?? ({} as DocsJson);
    const reextracted = d?.extractTimestamp && d?.gatherTimestamp ? d.extractTimestamp > d.gatherTimestamp : null;
    if (reextracted) notes.push('docs_json was re-extracted after the crawl; its values are not the detection-time values.');

    const ctx: SampleContext = {
      sampleKey: key,
      anomaly: { id: a.id, retailer: a.retailer, attribute: a.attribute, page_type: a.page_type, issue_type: a.issue_type, verdict: a.verdict, review_status: a.review_status, first_seen_at: a.first_seen_at, last_seen_at: a.last_seen_at },
      attribute,
      occurrence_at: toUtc(occ.occurred_at),
      evidence: e,
      engineer_sample_label: labels?.[key.evidenceIndex] ?? null,
      crawl,
      docs: d ? docs : null,
      docs_status: docsRes?.status ?? null,
      docs_extract_value: d ? (extract as Record<string, unknown>)[attribute.replace(/^extract\./, '')] ?? null : null,
      anchor: d?.gatherTimestamp ? toUtc(d.gatherTimestamp) : crawl ? `${crawl.date}T23:59:59.000Z` : toUtc(occ.occurred_at),
      checks: { productNo_metadata_vs_extract: d ? d.productNo === d.extractProductNo : null, docs_reextracted_after_crawl: reextracted },
    };
    return { status: d ? 'OK' : 'PARTIAL', data: ctx };
  });
}

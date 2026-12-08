// Shared types. Pure data — no I/O.

/** One investigation unit: a single SKU evidence sample inside a Hub anomaly occurrence. */
export interface SampleKey {
  anomalyId: string;
  occurrenceId: string;
  evidenceIndex: number;
}
export const sampleKeyString = (k: SampleKey) => `${k.anomalyId}/${k.occurrenceId}/${k.evidenceIndex}`;

export type Classification = 'TRUE_ANOMALY' | 'FALSE_ANOMALY' | 'NEEDS_MANUAL_REVIEW';
export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';
export type RootCause =
  | 'EXTRACTION_FAILURE' | 'INCORRECT_EXTRACTION' | 'VALUE_MISSING' | 'LEGITIMATE_VALUE_CHANGE'
  | 'WEBSITE_LOADING_ISSUE' | 'LAZY_LOADING_ISSUE' | 'WEBSITE_ERROR' | 'LAYOUT_CHANGE'
  | 'PRODUCT_MISMATCH' | 'HISTORICAL_DATA_ISSUE' | 'LEGITIMATE_WEBSITE_STATE_CHANGE' | 'EXTRACTION_CORRECT' | 'UNKNOWN';
// EXTRACTION_CORRECT (compare-v3): the extracted value matches the anomaly-date screenshot; the detector flagged a correct value.
// VALUE_MISSING is kept for stored price-v1 results; price-v2 reports LEGITIMATE_WEBSITE_STATE_CHANGE with a detail (e.g. OUT_OF_STOCK).

export type AgentStatus = 'OK' | 'PARTIAL' | 'INCONCLUSIVE' | 'FAILED';

/** Every agent returns this envelope so results are traceable and composable. */
export interface AgentResult<T> {
  agent: string;
  status: AgentStatus;
  startedAt: string;
  finishedAt: string;
  data: T | null;
  notes: string[];      // human-readable observations / gaps
  errors: string[];
}

/** Evidence item as stored by Anomaly Hub in evidence_with_reasoning (fields vary by issue_type). */
export interface HubEvidence {
  url?: string;                     // screenshot .jpg (null-issues / llm_validated)
  gather_screenshot_url?: string;   // non-null-issues variant
  gather_url?: string;
  gather_descriptor_url?: string;
  gather_archive_url?: string;
  attribute_value?: string;
  page_value?: string;
  presence?: string;
  detected_via?: string;
  confidence?: string;
  reasoning?: string;
  anomaly_categories?: string;
  reason_evaluations?: string;
  historical_value?: unknown;
  [k: string]: unknown;
}

export interface HubAnomaly {
  id: string;
  retailer: string;
  attribute: string;
  page_type: string;
  issue_type: string;
  verdict: string | null;
  review_status: string | null;
  first_seen_at: string;
  last_seen_at: string;
  occurrence_count: number;
  source?: string;
  evidence_with_reasoning?: string | HubEvidence[] | null;
  [k: string]: unknown;
}

export interface HubOccurrence {
  id: string;
  anomaly_id: string;
  occurred_at: string;
  verdict: string | null;
  evidence_with_reasoning?: string | HubEvidence[] | null;
  sample_classifications?: unknown;
  [k: string]: unknown;
}

/** Normalised view of docs_json (first doc in the array). */
export interface DocsJson {
  docsUrl: string;
  type?: string;
  retailer?: string;
  country?: string;
  productNo?: string;          // metadata.productNo, cross-checked with extract.productNo
  extractProductNo?: string;
  variant?: string;
  seedId?: string;
  pageType?: string;
  productUrl?: string;
  gatherTimestamp?: string;    // crawl time — use this as the crawl date
  extractTimestamp?: string;   // may be a later re-extraction; do NOT treat as detection-time value
  screenshotUrl?: string;
  archiveUrl?: string;
  descriptorUrl?: string;
  name?: string;
  brand?: string;
  extract: Record<string, unknown>;
  parsed: Record<string, unknown>;
  feedback?: Record<string, unknown>;
}

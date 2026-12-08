// Anomaly Hub write client. One endpoint only, verified in anomaly-feedback-app (origin/main, 2026-12-01):
//   POST /api/anomalies/{anomaly_id}/review-signal
//   body { occurrence_id, evidence_index, verdict: 'true_anomaly'|'false_positive', fpReason, scope_type: 'generic'|'retailer_specific' }
//   → ReviewSignalResponse { id, anomaly_id, occurrence_id, evidence_index, signal_type, issue_type, status, reason, reviewed_by, reviewed_at }
// It upserts exactly one review_signals row keyed on (anomaly, occurrence, evidence_index); it never touches other samples.
// Not used on purpose:
//   - PUT /sample-classifications replaces the whole array and would overwrite other reviewers' labels.
//   - POST /classify only accepts deterministic anomalies and closes the anomaly on false_positive.
// There is no GET for review signals, so the POST response is the only confirmation the Hub offers.
// The upsert replaces any existing non-dismissed signal for the sample, including an engineer's (review_signal_service.py).

export interface ReviewSignal { occurrence_id: string; evidence_index: number; verdict: 'true_anomaly' | 'false_positive'; fpReason: string; scope_type: 'generic' | 'retailer_specific' }
export interface ReviewSignalResponse { id: string; anomaly_id: string; occurrence_id: string | null; evidence_index: number | null; signal_type: string; status: string; reason: string; reviewed_by: string; reviewed_at: string; issue_type?: string | null }
export interface WriteResult { status: number; body: unknown }

export interface HubWriter {
  name: string;
  configured: boolean;
  submitReviewSignal(anomalyId: string, s: ReviewSignal): Promise<WriteResult>;
}

export class HubHttpWriter implements HubWriter {
  name = 'anomaly-hub';
  constructor(private baseUrl: string, private sessionToken?: string, private timeoutMs = 20_000) {}
  get configured() { return !!this.sessionToken; }

  async submitReviewSignal(anomalyId: string, s: ReviewSignal): Promise<WriteResult> {
    if (!this.sessionToken) throw new Error('Hub writes not configured: HUB_SESSION_TOKEN is not set');
    // No automatic retry here: the action service owns retries so every attempt is audited.
    const res = await fetch(`${this.baseUrl}/api/anomalies/${encodeURIComponent(anomalyId)}/review-signal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${this.sessionToken}` },
      body: JSON.stringify(s),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* keep text */ }
    return { status: res.status, body };
  }
}

/** The Hub confirmed the change only if it echoes back the same sample, verdict and reason. */
export function confirmsSignal(anomalyId: string, s: ReviewSignal, r: WriteResult): { confirmed: boolean; why: string } {
  if (r.status < 200 || r.status >= 300) return { confirmed: false, why: `HTTP ${r.status}` };
  const b = r.body as Partial<ReviewSignalResponse> | null;
  if (!b || typeof b !== 'object') return { confirmed: false, why: 'response is not a review signal' };
  const checks: [boolean, string][] = [
    [b.anomaly_id === anomalyId, 'anomaly_id'],
    [b.occurrence_id === s.occurrence_id, 'occurrence_id'],
    [Number(b.evidence_index) === s.evidence_index, 'evidence_index'],
    [typeof b.id === 'string' && b.id.length > 0, 'id'],
    [s.verdict !== 'false_positive' || (b.reason ?? '').trim() === s.fpReason.trim(), 'reason'], // the Hub strips the reason
  ];
  const bad = checks.filter(([ok]) => !ok).map(([, n]) => n);
  return bad.length ? { confirmed: false, why: `response does not match the request (${bad.join(', ')})` } : { confirmed: true, why: `review signal ${b.id} (${b.signal_type ?? '?'} / ${b.status ?? '?'}) recorded by ${b.reviewed_by ?? '?'}` };
}

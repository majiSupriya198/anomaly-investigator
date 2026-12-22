// Read-only Anomaly Hub client. Endpoints verified against anomaly-feedback-app/app/api/routers/anomalies.py.
import type { HubAnomaly, HubEvidence, HubOccurrence } from '../core/types.js';
import { fetchWithRetry } from './http.js';

export interface HubSource {
  getAnomaly(id: string): Promise<HubAnomaly>;
  getOccurrences(id: string): Promise<HubOccurrence[]>;
  listAnomalies(q: Record<string, string | number>): Promise<{ items: HubAnomaly[]; total: number }>;
}

export class HubClient implements HubSource {
  constructor(private baseUrl: string, private sessionToken?: string) {
    if (!sessionToken) {
      console.warn('[hub] HUB_SESSION_TOKEN is not set — requests are sent without auth. ' +
        'The Hub currently serves these GETs anonymously (a reported security gap); do not rely on that.');
    }
  }

  private async get<T>(p: string): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.sessionToken) headers.authorization = `Bearer ${this.sessionToken}`;
    const res = await fetchWithRetry(`${this.baseUrl}/api${p}`, { method: 'GET', headers });
    if (!res.ok) throw new Error(`Hub GET ${p} → HTTP ${res.status}`);
    return res.json() as Promise<T>;
  }

  getAnomaly(id: string) { return this.get<HubAnomaly>(`/anomalies/${encodeURIComponent(id)}`); }
  getOccurrences(id: string) { return this.get<HubOccurrence[]>(`/anomalies/${encodeURIComponent(id)}/occurrences`); }
  listAnomalies(q: Record<string, string | number>) {
    const qs = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]));
    return this.get<{ items: HubAnomaly[]; total: number }>(`/anomalies?${qs}`);
  }
}

/** evidence_with_reasoning is stored as a JSON string; parse defensively. */
export function parseEvidence(raw: unknown): HubEvidence[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as HubEvidence[];
  if (typeof raw === 'string') {
    try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  return [];
}

/** Any GCS crawl object referenced by the evidence (screenshot, archive or docs). Not necessarily an image. */
export function screenshotUrlOf(e: HubEvidence): string | undefined {
  const cands = [e.url, e.gather_screenshot_url, e.gather_archive_url].filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u));
  return cands[0];
}

/** The sample's screenshot image (not the archived .html), or undefined when the crawl has none. */
export function screenshotImageUrlOf(e: HubEvidence): string | undefined {
  const cands = [e.url, e.gather_screenshot_url].filter((u): u is string => typeof u === 'string' && /^https?:\/\/\S+$/i.test(u.trim()));
  return cands.find((u) => /\.(jpe?g|png|webp)(\?|#|$)/i.test(u));
}

/** Some evidence carries the retailer product number in `url` instead of a link (detected_via "none"). */
export function productNoHintOf(e: HubEvidence): string | undefined {
  const u = typeof e.url === 'string' ? e.url.trim() : '';
  return /^[A-Za-z0-9-]{4,40}$/.test(u) && !/^https?:/.test(u) ? u : undefined;
}

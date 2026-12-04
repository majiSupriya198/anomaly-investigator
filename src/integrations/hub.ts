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

export function screenshotUrlOf(e: HubEvidence): string | undefined {
  const u = (e.url ?? e.gather_screenshot_url) as string | undefined;
  return u && /\.jpe?g$/i.test(u) ? u : u;
}

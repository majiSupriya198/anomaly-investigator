// Thin client for the local API. No credentials live in the browser; the server holds them.
export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { accept: 'application/json', ...(init?.json !== undefined ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body as T;
}

export const qs = (o: Record<string, string | number | undefined | null>) => {
  const p = new URLSearchParams();
  Object.entries(o).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); });
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const ENGINEER_KEY = 'ai.engineer';
export const getEngineer = () => { try { return localStorage.getItem(ENGINEER_KEY) ?? ''; } catch { return ''; } };
export const setEngineer = (v: string) => { try { localStorage.setItem(ENGINEER_KEY, v); } catch { /* storage unavailable */ } };

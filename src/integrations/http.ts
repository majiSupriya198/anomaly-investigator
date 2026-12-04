import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const CACHE_DIR = path.resolve('.cache/http');

/** fetch with retry for transient failures (429/5xx/network). */
export async function fetchWithRetry(url: string, init: RequestInit = {}, attempts = 3): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status} for ${url}`);
      return res;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw last;
}

/** GET with an on-disk cache keyed by URL. Only used for immutable evidence (GCS objects). */
export async function cachedGet(url: string): Promise<{ status: number; body: Buffer; contentType: string }> {
  const key = createHash('sha1').update(url).digest('hex');
  const file = path.join(CACHE_DIR, key);
  try {
    const meta = JSON.parse(await readFile(file + '.meta', 'utf8'));
    return { status: meta.status, contentType: meta.contentType, body: await readFile(file) };
  } catch { /* miss */ }
  const res = await fetchWithRetry(url);
  const body = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get('content-type') ?? '';
  if (res.ok) {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(file, body);
    await writeFile(file + '.meta', JSON.stringify({ status: res.status, contentType, url }));
  }
  return { status: res.status, body, contentType };
}

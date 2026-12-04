import 'dotenv/config';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';

export const OUT = path.resolve('poc/out');

/** The POC set: the spec's example anomaly (description) + the two Media-Markt-DE price anomalies. */
export const POC_ANOMALIES = [
  { id: '28ea1488-c8af-4bff-86b0-ef7d91c6a21d', note: 'spec example (extract.description) — out of MVP attribute scope' },
  { id: 'cb7481d1-bc69-4872-a931-25b95b1298bc', note: 'MM-DE price, non-null-issues' },
  { id: '19a7b5de-3a85-4923-8c8d-f93cabcd4c76', note: 'MM-DE price, null-issues, engineer-reviewed false_positive' },
];
export const SAMPLES_PER_ANOMALY = Number(process.env.POC_SAMPLES ?? 3);

export async function saveJson(rel: string, data: unknown) {
  const f = path.join(OUT, rel);
  await mkdir(path.dirname(f), { recursive: true });
  await writeFile(f, JSON.stringify(data, null, 2));
  return f;
}
export async function loadJson<T>(rel: string): Promise<T> {
  return JSON.parse(await readFile(path.join(OUT, rel), 'utf8'));
}
export async function saveText(rel: string, text: string) {
  const f = path.join(OUT, rel);
  await mkdir(path.dirname(f), { recursive: true });
  await writeFile(f, text);
  return f;
}

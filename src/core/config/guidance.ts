// Team false-positive rules (config/fp-feedback-rules.json, exported from the feedback tool).
// Active rules for the attribute are given to the vision model as reading guidance, most used first.
// Rules that decide an outcome on their own are also implemented in core/rules/decide.ts (they cite the rule id).
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export interface FeedbackRule { id: string; active: boolean; attributes: string[]; popularity: number; text: string }

const FILE = process.env.FP_RULES_FILE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../config/fp-feedback-rules.json');
let cache: FeedbackRule[] | null = null;

export function loadRules(file = FILE): FeedbackRule[] {
  if (cache && file === FILE) return cache;
  const rules = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as FeedbackRule[]) : [];
  if (file === FILE) cache = rules;
  return rules;
}

/** Active rules for an attribute (case-insensitive: the export has both extract.pricePerUnit and extract.priceperunit). */
export function guidanceFor(attribute: string, max = 8, rules = loadRules()): FeedbackRule[] {
  const a = attribute.toLowerCase();
  return rules.filter((r) => r.active && r.attributes?.some((x) => x.toLowerCase() === a))
    .sort((x, y) => y.popularity - x.popularity).slice(0, max);
}

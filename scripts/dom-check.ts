// npm run dom:check [-- --upload 4] [--all] — what the JSON-LD rules would change for samples that were already investigated.
// Read-only: uses the stored screenshot readings and the archived pages (no vision calls), and writes nothing to the database.
// Prints one CSV row per sample whose result changes (--all: every sample) and a summary on stderr.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { archiveUrlFor } from '../src/agents/reinvestigate.js';
import { decide } from '../src/core/rules/decide.js';
import { DOM_STATUS_LABEL, jsonLdEvidence } from '../src/core/evidence/jsonld.js';
import { fetchArchiveHtml } from '../src/integrations/gcs.js';
import { csvCell } from '../src/server/report.js';

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const upload = arg('--upload'), all = process.argv.includes('--all');
const db = new DatabaseSync(arg('--db') ?? path.resolve(process.env.DATA_DIR ?? '.data', 'investigator.db'), { readOnly: true });
const rows = db.prepare(`SELECT i.*, (SELECT input_json FROM agent_results a WHERE a.investigation_id = i.id AND a.agent IN ('root_cause','root_cause_stage2') ORDER BY a.id DESC LIMIT 1) AS input_json
  FROM investigations i WHERE i.status = 'COMPLETED' ${upload ? 'AND i.id IN (SELECT investigation_id FROM upload_items WHERE upload_id = ?)' : ''} ORDER BY i.id`).all(...(upload ? [Number(upload)] : [])) as any[];
console.log(['Internal ID', 'Retailer', 'Product Number', 'Attribute', 'Issue Type', 'Extracted Value', 'Screenshot Value', 'DOM Validation Result', 'JSON-LD Value', 'JSON-LD Path', 'Before', 'Rule before', 'After', 'Rule after', 'Reason after'].join(','));
const count: Record<string, number> = {};
const add = (k: string) => { count[k] = (count[k] ?? 0) + 1; };
for (const r of rows) {
  if (!r.input_json) continue;
  const inp = { ...JSON.parse(r.input_json), jsonld: null }, o = JSON.parse(r.outcome_json);
  const url = archiveUrlFor(o?.anomaly_date?.screenshot?.url);
  const page = url ? await fetchArchiveHtml(url).catch(() => ({ status: 0, html: null })) : { status: 0, html: null };
  const S = o?.screenshots?.vision?.analysed === false ? undefined : o?.screenshots?.vision?.shots?.find((s: any) => s.role === 'anomaly_date' && s.available);
  const jsonld = jsonLdEvidence({ html: page.html, httpStatus: page.status || null, attribute: r.attribute, extracted: inp.extractedAtDetection, seen: S?.visible_attribute_value, productNo: r.product_no, url: r.product_url,
    names: [r.product_name, S?.product_identity === 'MATCH' ? S.visible_product_name : null], gtin: o?.context?.docs_extract?.gtin, currency: inp.currency, decimal: inp.decimal, retailer: r.retailer });
  const before = decide(inp), after = decide({ ...inp, jsonld });
  const changed = before.classification !== after.classification;
  const type = r.issue_type === 'null-issues' ? 'null' : 'non-null';
  add(`${type}: ${DOM_STATUS_LABEL[jsonld.status]}`);
  if (changed) add(`${type}: ${before.classification} -> ${after.classification}`);
  if (changed || all) console.log([r.id, r.retailer, r.product_no, r.attribute, r.issue_type, inp.extractedAtDetection ?? 'null', after.comparison.screenshot_value, DOM_STATUS_LABEL[jsonld.status], jsonld.value, jsonld.path, before.classification, before.rule_id, after.classification, after.rule_id, after.reason].map(csvCell).join(','));
}
console.error(`${rows.length} sample(s) checked\n${Object.entries(count).sort().map(([k, n]) => `  ${k}: ${n}`).join('\n')}`);

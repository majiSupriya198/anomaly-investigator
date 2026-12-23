// Investigation report (CSV). One row per sample, built from the stored results; nothing is re-computed or invented.
import { NOT_WEB_RETAILER } from '../core/config/retailers.js';
import { isNullIssue, screenshotEvidence } from '../core/evidence/aiReason.js';
import { domStatus, fullExplanation, recommendedValue, screenshotStatus } from '../core/evidence/validation.js';

const STATUS_LABEL: Record<string, string> = {
  QUEUED: 'Queued', RUNNING: 'Running', COMPLETED: 'Completed', FAILED: 'Failed', OUT_OF_SCOPE: 'Out of scope', [NOT_WEB_RETAILER]: 'Not a Web Retailer',
};
const label = (v: unknown) => (v == null || v === '' ? '' : String(v).replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()));
const parse = (s: unknown) => { try { return typeof s === 'string' ? JSON.parse(s) : null; } catch { return null; } };

/** The screenshot the decision used (anomaly-date crawl), else the Hub evidence screenshot. */
function screenshotOf(r: any, o: any): string {
  const u = o?.decision?.comparison?.screenshot_url ?? o?.anomaly_date?.screenshot?.url ?? o?.context?.crawl?.screenshotUrl ?? o?.skipped?.evidence?.gather_screenshot_url ?? null;
  if (u) return String(u);
  const ev = o?.skipped?.evidence?.url ?? o?.context?.evidence?.url;
  return typeof ev === 'string' && /^https?:\/\/\S+\.(jpe?g|png|webp)(\?|#|$)/i.test(ev) ? ev : '';
}

export const REPORT_COLUMNS: [string, (r: any, o: any) => unknown][] = [
  ['ID', (r) => r.serial_no ?? r.id],  // serial number within the upload, as shown in the app
  ['Upload', (r) => (r.upload_id ? `#${r.upload_id}${r.upload_filename ? ` ${r.upload_filename}` : ''}` : '')],
  ['Product Number', (r, o) => r.product_no ?? o?.context?.productNo ?? ''],
  ['Product Name', (r) => r.product_name],
  ['Product URL', (r) => r.product_url],
  ['Retailer', (r) => r.retailer],
  ['Country', (r) => r.country],
  ['Attribute', (r) => r.attribute],
  ['Issue Type', (r) => r.issue_type],
  ['Investigation Status', (r) => STATUS_LABEL[r.status] ?? label(r.status)],
  ['Classification', (r) => label(r.classification)],
  ['Root Cause', (r) => label(r.root_cause)],
  ['Confidence', (r) => label(r.confidence)],
  ['Confidence Score', (r) => r.confidence_score],
  ['Eligibility', (r) => r.eligibility],
  ['Rule', (r) => r.rule_id],
  ['Extracted Value', (r) => r.current_value],
  ['Screenshot Value', (_r, o) => o?.decision?.comparison?.screenshot_value],
  ['Detected At', (r) => r.detected_at],
  ['Screenshot URL', (r, o) => screenshotOf(r, o)],
  ['Details', (r, o) => o?.decision?.reason ?? o?.skipped?.reason ?? (r.status === 'FAILED' ? r.last_error : '')],
  ['Recommended Action', (_r, o) => o?.decision?.recommended_action],
  ['Engineer Classification', (r) => label(r.engineer_classification)],
  ['Hub Review Status', (r) => r.hub_review_status],
  ['Hub Action', (r) => label(r.hub_action_status)],
  ['Anomaly ID', (r) => r.anomaly_id],
  ['Occurrence ID', (r) => r.occurrence_id],
  ['Sample Index', (r) => r.evidence_index],
  ['Pipeline Version', (r) => r.pipeline_version],
  ['Internal ID', (r) => r.id],       // database id, used in the app's page links (/i/<id>)
  ['Updated At', (r) => r.updated_at],
  ['Anomaly Type', (r) => (r.issue_type ? (isNullIssue(r.issue_type) ? 'Null' : 'Non-Null') : '')],
  ['AI-Detected Reason', (_r, o) => o?.context?.evidence?.reasoning ?? o?.skipped?.evidence?.reasoning],
  ['Detection Expectation', (_r, o) => { const x = o?.reason_check?.reason; return x?.expectation ? `${x.expected_in?.length ? `Headings named: ${x.expected_in.join(', ')}. ` : ''}${x.expectation}` : ''; }],
  ['Page Meets Expectation', (_r, o) => { const x = o?.reason_check; return x?.list_markup === 'PARAGRAPH' ? 'No' : x?.check?.meets_expectation && x.check.meets_expectation !== 'NO_EXPECTATION' ? label(x.check.meets_expectation) : ''; }],
  ['AI Reason Check', (_r, o) => (o?.reason_check?.assessment ? label(o.reason_check.assessment.status) : '')],
  ['Screenshot Evidence', (_r, o) => screenshotEvidence(o)],
  ['Evidence-Based Explanation', (_r, o) => fullExplanation(o)],
  ['Manual Review Required', (r) => (r.classification ? (r.classification === 'NEEDS_MANUAL_REVIEW' ? 'Yes' : 'No') : '')],
  ['Screenshot Validation Result', (_r, o) => screenshotStatus(o)],
  ['DOM Validation Result', (_r, o) => domStatus(o)],
  ['JSON-LD Extracted Value', (_r, o) => o?.jsonld?.value],
  ['JSON-LD Property Path', (_r, o) => o?.jsonld?.path],
  ['DOM Check Notes', (_r, o) => o?.jsonld?.note],
  ['Recommended Value', (_r, o) => recommendedValue(o)?.value],
  ['Recommended Value Source', (_r, o) => recommendedValue(o)?.source],
];

/** RFC 4180 quoting; text starting with = + - @ gets a leading apostrophe so spreadsheets don't run it as a formula. */
export function csvCell(v: unknown): string {
  if (v == null) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function reportCsv(rows: any[]): string {
  const lines = [REPORT_COLUMNS.map(([h]) => h).join(',')];
  for (const r of rows) { const o = parse(r.outcome_json); lines.push(REPORT_COLUMNS.map(([, f]) => csvCell(f(r, o))).join(',')); }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'; // BOM: Excel opens UTF-8 (accents, ₹, €) correctly
}

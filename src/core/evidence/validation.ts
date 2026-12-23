// Validation results per evidence source (screenshot, DOM) and the combined explanation, for the queue, the page and the report.
// Built from the stored outcome only; nothing is decided here.
import { DOM_STATUS_LABEL, preferredQuantity, type JsonLdEvidence } from './jsonld.js';
import { evidenceExplanation } from './aiReason.js';
import { attributeSpec } from '../compare/values.js';

const shotOf = (o: any) => (o?.screenshots?.vision?.analysed === false ? null : o?.screenshots?.vision?.shots?.find((s: any) => s.role === 'anomaly_date' && s.available !== false) ?? null);

/** Screenshot Match / Mismatch / Attribute Not Visible / Unavailable / Manual Review Required. */
export function screenshotStatus(o: any): string {
  const c = o?.decision?.comparison, s = shotOf(o);
  if (!c) return '';
  if (!s || !c.screenshot_url) return 'Screenshot Unavailable';
  if (s.page_loading_status !== 'FULLY_LOADED' || s.website_error !== 'NONE' || c.identity_match === 'MISMATCH') return 'Manual Review Required';
  if (c.screenshot_value_state === 'DISPLAYED') {
    if (c.attribute_kind === 'flag' && c.normalized_extracted === 'absent' && c.result === 'BOTH_ABSENT') return 'Screenshot Attribute Not Visible';
    return c.result === 'MATCH' || c.result === 'BOTH_ABSENT' ? 'Screenshot Match' : c.result === 'NOT_COMPARABLE' && c.normalized_extracted !== 'absent' ? 'Manual Review Required' : 'Screenshot Mismatch';
  }
  return s.value_state === 'ABSENT' || c.screenshot_value_state === 'ABSENT' ? 'Screenshot Attribute Not Visible' : 'Manual Review Required';
}

export const domStatus = (o: any): string => (o?.jsonld ? DOM_STATUS_LABEL[(o.jsonld as JsonLdEvidence).status] ?? '' : '');

/** What the JSON-LD adds to a decision that the screenshot rules made. The J* rules already say it in their reason. */
export function domExplanation(o: any): string {
  const ld: JsonLdEvidence | null = o?.jsonld ?? null, d = o?.decision, c = d?.comparison;
  if (!ld || !c || /^J\d/.test(d.rule_id)) return '';
  const label = attributeSpec(c.attribute)?.label ?? c.attribute, isNull = c.normalized_extracted === 'absent', shown = c.screenshot_value_state === 'DISPLAYED';
  const at = `${ld.path} = "${(ld.value ?? '').slice(0, 120)}"`;
  if (isNull && d.classification === 'TRUE_ANOMALY' && shown && ld.usable) return `Attribute is available in both the DOM and screenshot, but the extraction returned null. JSON-LD: ${at}.`;
  if (isNull && d.classification === 'TRUE_ANOMALY' && shown && ld.status === 'DOM_ATTRIBUTE_NOT_FOUND' && c.attribute_kind !== 'variants') return `The JSON-LD has no ${label}, but the screenshot shows it, which is enough to know the extraction missed it.`;
  if (isNull && d.classification === 'FALSE_ANOMALY' && ld.status === 'DOM_ATTRIBUTE_NOT_FOUND') return `The page's JSON-LD has no ${label} either. ${ld.note.match(/Not used: .*$/)?.[0] ?? ''}`.trim();
  if (ld.status === 'DOM_UNAVAILABLE' || ld.status === 'DOM_NOT_APPLICABLE') return '';
  return `DOM check: ${ld.note}`;
}

/** Net quantity the crawler should have stored, for samples it missed: the more specific of JSON-LD and page, JSON-LD on a tie. */
export function recommendedValue(o: any): { value: string; source: 'JSON-LD' | 'Screenshot' } | null {
  const d = o?.decision, c = d?.comparison;
  if (c?.attribute !== 'extract.netQuantity' || d.classification !== 'TRUE_ANOMALY') return null;
  const chk = o?.reason_check?.check;
  const seen = c.screenshot_value_state === 'DISPLAYED' ? c.screenshot_value : chk?.text_role === 'ATTRIBUTE_VALUE' ? chk.visible_text ?? chk.value_elsewhere : null;
  return preferredQuantity(o?.jsonld?.usable ? o.jsonld.value : null, seen ?? null);
}
const valueToExtract = (o: any) => { const r = o?.jsonld ? recommendedValue(o) : null; return r && !/is the value to extract/.test(o.decision.reason) ? `Value to extract: "${r.value}" (${r.source}).` : ''; };

export const fullExplanation = (o: any): string => [evidenceExplanation(o), domExplanation(o), valueToExtract(o)].filter(Boolean).join(' ');

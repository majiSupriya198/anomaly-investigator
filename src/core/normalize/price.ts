// Price normalisation. Distinguishes NULL / missing / empty / zero / value and keeps the raw string.
export type PriceKind = 'missing' | 'null' | 'empty' | 'zero' | 'value' | 'unparseable';

export interface NormalizedPrice {
  kind: PriceKind;
  amount: number | null;
  currency: string | null;
  raw: unknown;
  flags: string[]; // e.g. 'signed' (+795 loyalty-points style), 'per_unit', 'ambiguous_separator'
  /** Other readings of an ambiguous separator, e.g. "10.990" = 10990 (thousands) or 10.99 (decimal). Matched exactly only. */
  alternatives?: number[];
}

const CURRENCY: [RegExp, string][] = [
  [/€|\beur\b/i, 'EUR'], [/£|\bgbp\b/i, 'GBP'], [/\$|\busd\b/i, 'USD'], [/\bchf\b/i, 'CHF'], [/\bpln\b|zł/i, 'PLN'], [/\bsek\b|\bkr\b/i, 'SEK'], [/₹|\binr\b|\brs\.?\s/i, 'INR'], [/¥|\bjpy\b/i, 'JPY'],
];

/**
 * Parse a locale-formatted price string.
 * Handles "114,99€", "795,- €", "1.299,00 €", "1,299.00", "€ 49.99", "&euro;49,99", "+795".
 * `missing` = key absent (undefined); `null` = explicit null or the literal "None"/"null".
 */
export type DecimalSep = ',' | '.';

/**
 * `decimal`: the retailer's decimal separator when known. Then a single separator is read unambiguously
 * ("1.250€" on a German site is 1250; "10.990" on a US site is 10.99) and no alternative reading is offered.
 */
export function normalizePrice(raw: unknown, defaultCurrency: string | null = null, decimal: DecimalSep | null = null): NormalizedPrice {
  const flags: string[] = [];
  if (raw === undefined) return { kind: 'missing', amount: null, currency: null, raw, flags };
  if (raw === null) return { kind: 'null', amount: null, currency: null, raw, flags };
  if (typeof raw === 'number') {
    return { kind: raw === 0 ? 'zero' : 'value', amount: raw, currency: defaultCurrency, raw, flags };
  }
  let s = String(raw)
    .replace(/&euro;/gi, '€').replace(/&nbsp;| | /g, ' ').replace(/&amp;/g, '&')
    .trim();
  if (s === '') return { kind: 'empty', amount: null, currency: null, raw, flags };
  if (/^(none|null|undefined|n\/a)$/i.test(s)) return { kind: 'null', amount: null, currency: null, raw, flags };

  let currency = defaultCurrency;
  for (const [re, code] of CURRENCY) if (re.test(s)) { currency = code; break; }
  if (/^\s*\+/.test(s)) flags.push('signed');
  if (/\/\s*(kg|l|stk|stück|100\s?g|unit)/i.test(s)) flags.push('per_unit');

  // keep first numeric token, allowing ",-" / ".-" whole-number suffix
  const m = s.match(/\d[\d.,\s'’]*(?:[.,]-)?/);
  if (!m) return { kind: 'unparseable', amount: null, currency, raw, flags };
  let num = m[0].replace(/[\s'’]/g, '').replace(/[.,]-$/, '');

  const lastComma = num.lastIndexOf(','), lastDot = num.lastIndexOf('.');
  // A single separator followed by exactly three digits ending in 0 ("10.990", "10,990") has a second, decimal reading.
  // Ones not ending in 0 ("1.125€") stay unambiguous: 1.125 is not a price with cents, so "1.125€" never equals 1.13.
  const single = (lastComma >= 0) !== (lastDot >= 0) && num.split(/[.,]/).length === 2;
  if (single && decimal) {
    // Known locale: the single separator is the decimal separator or a thousands separator, never both.
    const sep = lastComma >= 0 ? ',' : '.';
    const amount = Number(sep === decimal ? num.replace(sep, '.') : num.replace(sep, ''));
    if (!Number.isFinite(amount)) return { kind: 'unparseable', amount: null, currency, raw, flags };
    return { kind: amount === 0 ? 'zero' : 'value', amount, currency, raw, flags };
  }
  // Unknown locale: three digits ending in 0 after a single separator also have a decimal reading ("10.990" = 10.99).
  const alt = single && /[.,]\d\d0$/.test(num) && !/^0[.,]/.test(num) ? Number(num.replace(/[.,]/, '.')) : null;
  if (lastComma >= 0 && lastDot >= 0) {
    // the later separator is the decimal separator
    const dec = lastComma > lastDot ? ',' : '.';
    const thou = dec === ',' ? '.' : ',';
    num = num.split(thou).join('').replace(dec, '.');
  } else if (lastComma >= 0) {
    const decimals = num.length - lastComma - 1;
    num = decimals === 3 && num.split(',').length > 1 && !/^0,/.test(num) ? num.replace(/,/g, '') : num.replace(/,/g, '.');
  } else if (lastDot >= 0) {
    const parts = num.split('.');
    if (parts.length > 2 || (parts[1]?.length === 3 && parts[0] !== '0')) num = parts.join('');
  }
  const amount = Number(num);
  if (!Number.isFinite(amount)) return { kind: 'unparseable', amount: null, currency, raw, flags };
  if (alt !== null && Number.isFinite(alt) && alt !== amount) { flags.push('ambiguous_separator'); return { kind: amount === 0 ? 'zero' : 'value', amount, currency, raw, flags, alternatives: [alt] }; }
  return { kind: amount === 0 ? 'zero' : 'value', amount, currency, raw, flags };
}

export const isAbsent = (p: NormalizedPrice) => p.kind === 'missing' || p.kind === 'null' || p.kind === 'empty';

/** Equal when both have amounts within tolerance and currencies don't conflict. */
export function pricesEqual(a: NormalizedPrice, b: NormalizedPrice, tol = 0.01): boolean | null {
  if (a.amount === null || b.amount === null) return null;
  if (a.currency && b.currency && a.currency !== b.currency) return false;
  if (Math.abs(a.amount - b.amount) <= tol) return true;
  // Alternative readings of an ambiguous separator only count as an exact match.
  const ra = [a.amount, ...(a.alternatives ?? [])], rb = [b.amount, ...(b.alternatives ?? [])];
  return ra.some((x) => rb.some((y) => Math.abs(x - y) < 1e-9));
}

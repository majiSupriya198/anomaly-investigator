// Retailer- and attribute-specific settings. Changes here must go through review (see feedback → proposed rules).
export interface RetailerConfig {
  currency: string | null;   // default currency when a value carries no symbol; null = make no assumption
  /** Decimal separator of displayed prices; null = unknown (ambiguous values like "10.990" then get both readings). */
  decimal: ',' | '.' | null;
  oosPhrases: string[];
  /** Vertical crop (px) that contains the hero buy box in full-page screenshots. */
  heroCropPx: number;
}

export const RETAILERS: Record<string, RetailerConfig> = {
  'Media-Markt-DE': {
    currency: 'EUR',
    decimal: ',',
    oosPhrases: ['Dieser Artikel ist bald wieder verfügbar', 'Dieser Artikel ist dauerhaft ausverkauft', 'Leider keine Lieferung möglich'],
    heroCropPx: 2200,
  },
  'Bol-NL': { currency: 'EUR', decimal: ',', oosPhrases: ['Niet leverbaar', 'Tijdelijk uitverkocht'], heroCropPx: 2200 },
};
// Out-of-stock price behaviour lives in config/rules.ts (RETAILER_RULES), with its basis and version.

// Decimal separator by the country suffix of the retailer name, for retailers without their own entry.
const COMMA_DECIMAL = new Set(['DE', 'NL', 'FR', 'ES', 'IT', 'PT', 'BE', 'AT', 'NO', 'SE', 'DK', 'FI', 'PL', 'CZ', 'BR', 'TR']);
const DOT_DECIMAL = new Set(['US', 'UK', 'GB', 'CA', 'IN', 'JP', 'AU', 'MX', 'SG', 'AE', 'SA']);
export function decimalFor(retailer: string): ',' | '.' | null {
  const cc = retailer.match(/-([A-Z]{2})$/)?.[1];
  return cc ? (COMMA_DECIMAL.has(cc) ? ',' : DOT_DECIMAL.has(cc) ? '.' : null) : null;
}

export const retailerConfig = (r: string): RetailerConfig =>
  RETAILERS[r] ?? { currency: null, decimal: decimalFor(r), oosPhrases: [], heroCropPx: 2200 };

// ---- Retailer channel. Anomaly Hub names app, third-party (3P) and API feeds with a name token, e.g. "Tesco-APP-UK".
// Their samples usually have no screenshot (the evidence `url` holds a product number), so there is nothing to compare.
export type RetailerChannel = 'WEB' | 'APP' | '3P' | 'API';
const CHANNEL_TOKEN = /(?:^|[-_\s])(APP|3P|API)(?=$|[-_\s])/i;
export function retailerChannel(retailer: string | null | undefined): RetailerChannel {
  const m = CHANNEL_TOKEN.exec(String(retailer ?? ''));
  return m ? (m[1]!.toUpperCase() as RetailerChannel) : 'WEB';
}
export const NOT_WEB_RETAILER = 'NOT_WEB_RETAILER' as const;

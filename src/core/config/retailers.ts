// Retailer- and attribute-specific settings. Changes here must go through review (see feedback → proposed rules).
export interface RetailerConfig {
  currency: string;
  /** If true, a null price on an explicitly out-of-stock page is correct (not an anomaly). */
  allowMissingPriceWhenOOS: boolean;
  oosPhrases: string[];
  /** Vertical crop (px) that contains the hero buy box in full-page screenshots. */
  heroCropPx: number;
}

export const RETAILERS: Record<string, RetailerConfig> = {
  'Media-Markt-DE': {
    currency: 'EUR',
    // Basis: engineer review of anomaly 19a7b5de (price null-issues on OOS products) = false_positive.
    allowMissingPriceWhenOOS: true,
    oosPhrases: ['Dieser Artikel ist bald wieder verfügbar', 'Dieser Artikel ist dauerhaft ausverkauft', 'Leider keine Lieferung möglich'],
    heroCropPx: 2200,
  },
};

export const retailerConfig = (r: string): RetailerConfig =>
  RETAILERS[r] ?? { currency: 'EUR', allowMissingPriceWhenOOS: false, oosPhrases: [], heroCropPx: 2200 };

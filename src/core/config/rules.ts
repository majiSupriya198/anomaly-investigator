// Configurable business rules. The decision engine reads these tables; it has no retailer names in it.
// Adding a retailer behaviour = adding a row here, with its basis (engineer-reviewed anomaly or confirmed retailer behaviour).
// Changes go through code review; engineer feedback can propose rows but never adds them automatically.

export type Condition = 'OUT_OF_STOCK' | 'DISCONTINUED' | 'NO_ACTIVE_PROMOTION' | 'NO_REVIEWS' | 'NO_IMAGE_ON_SOURCE' | 'NO_DESCRIPTION_ON_SOURCE' | 'STORE_NOT_SELECTED';
export type EvidenceKind =
  | 'identity'                   // product identity established (docs/URL/page or vision)
  | 'availability_confirmed'     // ≥1 strong source for the condition (same-crawl crawler value, schema.org offer, or vision)
  | 'attribute_absent_on_page'   // the attribute is not shown for the hero product (vision NOT_VISIBLE, or no hero offer price + detector read "absent")
  | 'page_loaded';               // page rendered, not blocked

/** Generic attribute dependencies: what must be true on the source page for a missing value to be legitimate. */
export interface DependencyRule { attribute: string; depends_on: string; condition: Condition; meaning: string; active: boolean }

export const DEPENDENCIES: DependencyRule[] = [
  { attribute: 'extract.price', depends_on: 'extract.outOfStock', condition: 'OUT_OF_STOCK', meaning: 'Some retailers hide the price of out-of-stock products; a missing price can then be correct.', active: true },
  { attribute: 'extract.price', depends_on: 'extract.outOfStock', condition: 'DISCONTINUED', meaning: 'Discontinued products often show no price.', active: true },
  { attribute: 'extract.promotionPrice', depends_on: 'extract.promotionText', condition: 'NO_ACTIVE_PROMOTION', meaning: 'No promotion price exists without an active promotion.', active: false },
  { attribute: 'feedback.avgRating', depends_on: 'feedback.commentCount', condition: 'NO_REVIEWS', meaning: 'A product without reviews has no rating.', active: false },
  { attribute: 'feedback.commentCount', depends_on: 'feedback.commentCount', condition: 'NO_REVIEWS', meaning: 'Review count is absent or zero when the retailer shows no reviews.', active: false },
  { attribute: 'extract.imageUrl', depends_on: 'page.image', condition: 'NO_IMAGE_ON_SOURCE', meaning: 'No image URL when the source page has no product image.', active: false },
  { attribute: 'extract.description', depends_on: 'page.description', condition: 'NO_DESCRIPTION_ON_SOURCE', meaning: 'No description when the retailer provides none.', active: false },
  { attribute: 'extract.price', depends_on: 'metadata.storeNo', condition: 'STORE_NOT_SELECTED', meaning: 'Store-specific prices need a selected store or location.', active: false },
];
// active=false: declared for the next attributes; only price is investigated in this pipeline version.

/** Confirmed retailer behaviour for a dependency. Without a row, the engine does not assume the behaviour. */
export interface RetailerRule {
  id: string; version: number;
  retailer: string; country: string;
  attribute: string; depends_on: string; condition: Condition;
  expected: 'VALUE_ABSENT';          // what the retailer shows for the attribute under the condition
  classification: 'FALSE_ANOMALY';  // classification when extraction is consistent with that behaviour
  root_cause: 'LEGITIMATE_WEBSITE_STATE_CHANGE';
  evidence_required: EvidenceKind[];
  basis: string; added: string;
}

const OOS_PRICE_EVIDENCE: EvidenceKind[] = ['identity', 'availability_confirmed', 'attribute_absent_on_page', 'page_loaded'];

export const RETAILER_RULES: RetailerRule[] = [
  { id: 'MM-DE.price.oos', version: 1, retailer: 'Media-Markt-DE', country: 'DE', attribute: 'extract.price', depends_on: 'extract.outOfStock', condition: 'OUT_OF_STOCK',
    expected: 'VALUE_ABSENT', classification: 'FALSE_ANOMALY', root_cause: 'LEGITIMATE_WEBSITE_STATE_CHANGE', evidence_required: OOS_PRICE_EVIDENCE,
    basis: 'Engineer review of anomaly 19a7b5de (price null-issues on out-of-stock products) = false_positive.', added: '2026-12-05' },
  { id: 'Bol-NL.price.oos', version: 1, retailer: 'Bol-NL', country: 'NL', attribute: 'extract.price', depends_on: 'extract.outOfStock', condition: 'OUT_OF_STOCK',
    expected: 'VALUE_ABSENT', classification: 'FALSE_ANOMALY', root_cause: 'LEGITIMATE_WEBSITE_STATE_CHANGE', evidence_required: OOS_PRICE_EVIDENCE,
    basis: 'Retailer behaviour confirmed by the investigation owner (2026-12-07); archived page of anomaly 7825eae4 has "Niet leverbaar" in the page text and no structured offer for the product number (buy box not checked visually).', added: '2026-12-07' },
];

export const findRetailerRule = (retailer: string, attribute: string, condition: Condition, rules = RETAILER_RULES) =>
  rules.find((r) => r.retailer === retailer && r.attribute === attribute && r.condition === condition) ?? null;

// Six-month historical extraction query for sku_detail_v2 (Delta, partitioned by timestamp_date, ~4.2 TB, no clustering).
// Optimisations: partition pruning on timestamp_date first; only the nested columns we need; batch many SKUs of one
// retailer into a single scan (one IN list) instead of one query per SKU. All values are bound parameters.
export interface HistoryQueryInput {
  retailer: string;
  productNos: string[];
  windowStart: string; // YYYY-MM-DD, inclusive (= first detection − 183 days)
  windowEnd: string;   // YYYY-MM-DD, inclusive (latest available; rows after first detection are used only for "latest", never as baseline)
  storeNo?: string | null;
  table?: string;
  /** Extra attribute column (e.g. extract.description), returned as attr_value. Must come from historyAttrColumn(). */
  attrColumn?: string | null;
}

/** Attribute columns the base query already returns. */
const BASE_COLUMNS = new Set(['extract.price', 'extract.outofstock']);
const ATTR_COLUMN_RE = /^(extract|feedback)\.[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The sku_detail_v2 column holding an anomaly attribute's history, or null when the base query already has it (price, outOfStock). */
export function historyAttrColumn(attribute: string | null | undefined): string | null {
  const a = String(attribute ?? '').replace(/`/g, '').trim();
  if (!a || BASE_COLUMNS.has(a.toLowerCase())) return null;
  return ATTR_COLUMN_RE.test(a) ? a : null;
}

/** Databricks error for a struct field that doesn't exist in the table (the attribute isn't stored there). */
export const isMissingColumnError = (e: unknown) => /UNRESOLVED_COLUMN|FIELD_NOT_FOUND|No such struct field|cannot resolve|INVALID_EXTRACT_FIELD/i.test(String((e as Error)?.message ?? e));

export function buildHistoryQuery(q: HistoryQueryInput): { sql: string; params: Record<string, string> } {
  if (!q.productNos.length) throw new Error('productNos required');
  if (q.productNos.length > 500) throw new Error('batch at most 500 productNos per query');
  const table = q.table ?? 'common_catalog.gather_data.sku_detail_v2';
  if (!/^[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+$/i.test(table)) throw new Error('invalid table');
  const params: Record<string, string> = { retailer: q.retailer, window_start: q.windowStart, window_end: q.windowEnd };
  const placeholders = q.productNos.map((p, i) => { params[`p${i}`] = p; return `:p${i}`; }).join(', ');
  if (q.attrColumn != null && !ATTR_COLUMN_RE.test(q.attrColumn)) throw new Error('invalid attribute column');
  // Long text (descriptions) is truncated: the history view needs the value's identity over time, not the full text.
  const attrSelect = q.attrColumn ? `\n  substr(CAST(d.${q.attrColumn} AS STRING), 1, 1000) AS attr_value,` : '';
  let storeClause = '';
  if (q.storeNo) { params.store_no = q.storeNo; storeClause = 'AND d.metadata.storeNo = :store_no'; }
  const sql = `
SELECT DISTINCT
  d.id                       AS id,
  d.timestamp                AS ts,
  d.timestamp_date           AS crawl_date,
  d.extract.productNo        AS product_no,
  d.metadata.variant         AS variant,
  d.metadata.storeNo         AS store_no,
  d.extract.price            AS extract_price,
  d.parsed.price             AS parsed_price,
  d.parsed.currency          AS currency,
  d.extract.outOfStock       AS out_of_stock,
  d.metadata.isImputed       AS is_imputed,
  d.duplicate                AS duplicate,
  d.gather.url               AS url,
  d.gather.screenshotURL     AS screenshot_url,
  d.priceAlert.changeType    AS price_alert_change,
  d.priceAlert.oldPrice      AS price_alert_old_price,${attrSelect}
  d.docPath                  AS doc_path,
  d._insertTimestamp         AS inserted_at   -- table is append-only: each re-extraction adds a version of the same crawl
FROM ${table} d
WHERE d.timestamp_date BETWEEN CAST(:window_start AS DATE) AND CAST(:window_end AS DATE)
  AND d.metadata.retailer = :retailer
  AND d.extract.productNo IN (${placeholders})
  ${storeClause}
ORDER BY product_no, ts, inserted_at`.trim();
  return { sql, params };
}

export const minusDays = (isoDate: string, days: number) =>
  new Date(new Date(isoDate.slice(0, 10) + 'T00:00:00Z').getTime() - days * 86400000).toISOString().slice(0, 10);

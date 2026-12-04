# Anomaly investigator (POC)

Read-only investigation of Anomaly Hub anomalies (MVP scope: Media-Markt-DE, `extract.price`).
The unit of investigation is one evidence sample: `(anomaly_id, occurrence_id, evidence_index)`.

## Setup
```bash
npm install
cp .env.example .env   # fill HUB_SESSION_TOKEN, DBX_*, and (optionally) ANTHROPIC_API_KEY
```
Without `ANTHROPIC_API_KEY` the vision agent runs as a mock and every price sample ends in NEEDS_MANUAL_REVIEW.

## POC pipeline
```bash
npx tsx src/poc/step1_hub_docs.ts      # Hub anomaly + occurrences + evidence, docs_json per sample
npx tsx src/poc/step3_dbx_schema.ts    # Databricks table list and schemas
npx tsx src/poc/step4_investigate.ts   # 6-month history, A/B/C screenshots, vision, decision
npx tsx src/poc/step5_report.ts        # poc/out/REPORT.md
npm test
```
Outputs go to `poc/out/` (git-ignored): per-sample `context.json`, `report.json`, hero crops, and the SQL as run.

## Data facts this relies on (verified)
- GCS crawl objects: `storage/<retailer>/pages/YYYY/MM/DD/<pageType>/{<id>.jpg,<id>.html,<id>.json,docs_<id>.json}`, `id = sha1("<url>-<retailer>-<variant|null>")`.
- docs_json can reflect a later re-extraction (`extract.timestamp` > `gather.timestamp`); never treat it as the value at detection time.
- `sku_detail_v2` is append-only: each re-extraction adds a row for the same crawl (`_insertTimestamp`). History uses the version inserted before the anomaly occurrence.
- Never filter `sku_detail_v2` with `OR gather.url = …`; it defeats data skipping (minutes vs seconds).

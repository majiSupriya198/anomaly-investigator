# Anomaly investigator

Read-only investigation of Anomaly Hub anomalies (MVP scope: Media-Markt-DE, `extract.price`).
The unit of investigation is one evidence sample: `(anomaly_id, occurrence_id, evidence_index)`.

## Setup
```bash
npm install
cp .env.example .env   # fill HUB_SESSION_TOKEN, DBX_*, and (optionally) ANTHROPIC_API_KEY
```
Without `ANTHROPIC_API_KEY` the vision agent runs as a mock and every price sample ends in NEEDS_MANUAL_REVIEW.

## MVP app
```bash
npm run dev        # API on 127.0.0.1:8787 (API_PORT) + web UI on http://127.0.0.1:5173
npm run build && npm start   # API also serves the built UI from dist/web
```
- **Dashboard:** KPIs, filters, root-cause chart, and "Start an investigation" (single sample, or up to 50 samples of one occurrence).
- **Investigation page:** sections A–E (anomaly info, A/B/C screenshots with zoom and attribute highlight, 6-month history table and chart, one card per agent with raw input/output, final decision plus engineer override).
- **Review queue:** completed samples nobody has labelled yet (target: 30–50 Media-Markt-DE price samples).
- **Accuracy:** agreement, precision of TRUE/FALSE decisions, manual-review rate, breakdowns, common misses, and rule proposals.

How it works:
- Agents (`src/agents/`): anomaly investigation → historical data → screenshot comparison → product identification → root cause (deterministic, `src/core/rules/price.ts`). Each returns an `AgentResult` envelope, and every run's inputs and outputs are stored in SQLite (`.data/investigator.db`, git-ignored).
- Queue: one row per sample and pipeline version (idempotent), concurrency 2 (`WORKER_CONCURRENCY`), retries with backoff for transient errors, fail-fast on 401/403, and resume after restart. A decision is never made when an agent failed.
- Bulk runs do one batched Databricks scan for all products first, then release the samples. Bulk is limited to the MVP scope.
- Read-only: the server only issues GETs to Anomaly Hub and SELECTs to Databricks, and binds to localhost. Credentials stay in the server's `.env` and never reach the browser.
- Feedback is stored locally with AI vs engineer classification, root causes, reason (required when disagreeing), screenshot references and historical evidence. Rule proposals need approval by a different engineer, and approval only records the decision; rules change through code review.
- Spec endpoints: `POST /api/anomalies/investigate`, `POST /api/anomalies/bulk-investigate`, `GET /api/anomalies/:id[/history|/screenshots|/agent-results|/validation]`, `POST /api/anomalies/:id/feedback`, `GET /api/dashboard/summary|accuracy`. `:id` is the investigation (sample) id; the same routes are also served under `/api/investigations`.

Offline mode: `HISTORY_SOURCE=poc-snapshot npm run dev` reads the Databricks rows saved by the POC run (`poc/out/**/report.json`) instead of querying Databricks. It only covers the POC samples, and every result is labelled as a snapshot.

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
- Upstream `parsed.price` misreads German thousands separators (`"1.125€"` → 1.13). Amounts here come from our own normaliser over `extract.price`; the history agent flags disagreements.

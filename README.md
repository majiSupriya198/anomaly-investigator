# Anomaly investigator

Investigation of Anomaly Hub anomalies (scope: price, availability, rating and review count on detail pages, any retailer). Hub actions default to SHADOW (no writes).
The unit of investigation is one evidence sample: `(anomaly_id, occurrence_id, evidence_index)`.

## Setup
```bash
npm install
cp .env.example .env   # fill HUB_SESSION_TOKEN, DBX_*, and (optionally) GEMINI_API_KEY or ANTHROPIC_API_KEY
```
Without a vision key (`GEMINI_API_KEY` or `ANTHROPIC_API_KEY`) the vision agent runs as a mock: the anomaly-date screenshot isn't read, price samples fall back to the archived page (approval only), and other attributes stay in manual review.

### Vision provider (Gemini or Claude)

`VISION_PROVIDER` picks the model: `gemini`, `anthropic` or `mock`. Left empty, the app uses Anthropic if `ANTHROPIC_API_KEY` is set, else Gemini if `GEMINI_API_KEY` is set, else the mock. Both providers get the same prompt and the same output schema, and read the screenshot blind, so the decision rules don't change.

Gemini setup:
1. Create an API key in Google AI Studio (aistudio.google.com → Get API key). A Gemini app subscription (Gemini Pro / Google One AI Premium) doesn't include API access; the key is billed separately on a Google Cloud project. Use a paid-tier project for internal screenshots: on the free tier Google may use inputs to improve its products.
2. In `.env`: `VISION_PROVIDER=gemini`, `GEMINI_API_KEY=<your key>`, optionally `GEMINI_MODEL` (default `gemini-pro-latest`, Google's alias for its newest Pro model).
3. `npm run vision:check` checks the key, then makes one tiny test generation (a few tokens): Google keeps metadata for retired models, so only a generation proves the model works. On failure, and with `npm run vision:check -- --list`, it lists the models the key can call. Pro models have no free-tier quota (HTTP 429 `limit: 0`): turn on billing for the key's project.
4. Restart the server. The header and the log show `vision=gemini:<model>`.

The key is sent only in the `x-goog-api-key` header from the server process; it never reaches the browser, URLs or logs.

## MVP app
```bash
npm run dev        # API on 127.0.0.1:8787 (API_PORT) + web UI on http://127.0.0.1:5173
npm run build && npm start   # API also serves the built UI from dist/web
```
- **Dashboard:** KPIs, filters, root-cause chart, upload list, and "Pick from Anomaly Hub" (price anomalies for any retailer).
- **Upload anomaly file:** drop an Anomaly Hub export (CSV with `id, retailer, attribute, page_type, review_status, …`), or any CSV/TSV/JSON/text with anomaly IDs or Hub links. Optional `occurrence_id` and `sample` columns pick specific samples; otherwise the latest occurrence's samples are used.
  - Filters use the file's own columns before any Hub call. Defaults: attribute `extract.price`, page type `detail` (search pages have no product number yet). Optional: Hub review (reviewed / unreviewed) and retailer.
  - Preview resolves only the matching anomalies against Anomaly Hub and shows the sample count; nothing is queued until you confirm. Limits apply after filtering: 300 anomalies and 1,000 samples per upload (use "samples per anomaly" to cap).
- **Investigation page:** sections A–E (anomaly info, A/B/C screenshots with zoom and attribute highlight, 6-month history table and chart, one card per agent with raw input/output, final decision plus engineer override).
- **Review queue:** completed samples nobody has labelled yet (target: 30–50 Media-Markt-DE price samples).
- **Accuracy:** agreement, precision of TRUE/FALSE decisions, manual-review rate, breakdowns, common misses, and rule proposals.

How it works:
- Agents (`src/agents/`): anomaly investigation → historical data → screenshot comparison → product identification → root cause (deterministic, `src/core/rules/decide.ts`). Each returns an `AgentResult` envelope, and every run's inputs and outputs are stored in SQLite (`.data/investigator.db`, git-ignored).
- Queue: one row per sample and pipeline version (idempotent), concurrency 2 (`WORKER_CONCURRENCY`), retries with backoff for transient errors, fail-fast on 401/403, and resume after restart. A decision is never made when an agent failed.
- Bulk runs do one batched Databricks scan for all products first, then release the samples. Bulk and uploads cover any retailer; only price on detail pages is investigated (other attributes are reported as out of scope).
- Read-only: the server only issues GETs to Anomaly Hub and SELECTs to Databricks, and binds to localhost. Credentials stay in the server's `.env` and never reach the browser.
- Feedback is stored locally with AI vs engineer classification, root causes, reason (required when disagreeing), screenshot references and historical evidence. Rule proposals need approval by a different engineer, and approval only records the decision; rules change through code review.
- Spec endpoints: `POST /api/anomalies/investigate`, `POST /api/anomalies/bulk-investigate`, `GET /api/anomalies/:id[/history|/screenshots|/agent-results|/validation]`, `POST /api/anomalies/:id/feedback`, `GET /api/dashboard/summary|accuracy`. `:id` is the investigation (sample) id; the same routes are also served under `/api/investigations`.

Offline mode: `HISTORY_SOURCE=poc-snapshot npm run dev` reads the Databricks rows saved by the POC run (`poc/out/**/report.json`) instead of querying Databricks. It only covers the POC samples, and every result is labelled as a snapshot.

## Supported attributes (compare-v4)

Every detail-page attribute except `extract.imageUrl` is supported. The registry in `src/core/compare/values.ts` (`ATTRIBUTE_SPECS`) is the single source of truth for the pipeline scope, the upload filter and the vision hints. Each attribute has:

- **kind**: how values are normalised and compared. `price`, `availability`, `rating` and `count` work as before. The new kinds:
  - `unit_price`: price per base unit, so "1 kg = 9,98 €" equals "(9,98 €/kg)".
  - `quantity`: base units with multipacks, so "24 x 200ml" equals "4.8 l". `x` and `/` count as the same separator.
  - `long_text`: the visible excerpt must be contained in the extracted text.
  - `short_text`: case, accents and "Visit the … Store" noise are ignored.
  - `flag`: a yes/no reading.
  - `seller_type`: the seller name is mapped to 1P or 3P.
  - `identifier`: GTIN lists compare as sets, with 12-, 13- and 14-digit forms treated as equal.
  - `variants`: for groupId, whether the product has a variant selector.
- **region**:
  - `hero` sends the top of the page.
  - `full` sends the whole page as up to 6 tiles and records whether they reach the bottom.
- **absenceIsEvidence**: false for values that often exist only in the page source, a collapsed section or below the fold (GTIN, description, brand…). A screenshot that doesn't show the value never decides those.
- **dom**: when the screenshot can't settle the value, the archived HTML of the same crawl is checked (`src/core/evidence/dom.ts`). DOM-based decisions are capped at 79 (approval, never auto).

Team false-positive rules (`config/fp-feedback-rules.json`, exported from the feedback tool):
- The most-used active rules for each attribute go into the vision prompt.
- These rules decide outcomes in code:
  - a 0.00 price must be null;
  - text that exists only inside an image is not extractable;
  - values found in the DOM or JSON-LD are valid extractions;
  - item counts and bare numbers aren't a net quantity;
  - groupId applies only to products with variants.

## Null anomalies

Null and non-null anomalies run through the same pipeline. For `null-issues` samples one extra agent, `reason_check` (`src/agents/reasonCheck.ts`), tests the detector's explanation (`reasoning`, `presence` and `attribute_value` in the Hub evidence):

1. `parseAiReason` turns the explanation into a claim: value on page, not on page, out of stock, rendering issue, or no analysis (the detector's own checks failed).
2. The explanation is also read as the detection expectation: the headings the value should sit under and the format or rules a valid value must meet (`parseExpectation`). The second look gets the full explanation as a reference, checks that place on the page and reports `meets_expectation`. Team rules win when they disagree with it. The first vision reading stays blind; it never sees any of this.
3. A second, targeted look runs only when it can change the result: the detector and the first reading disagree, or a missing value could sit in a closed section. It says whether the claimed text is on the screenshot and whether it counts as the attribute under the team rules.
4. `decide.ts` applies the `NL*` rules, capped at 79. No null decision is eligible for automatic submission until the team has validated them. The reason is then marked supported, not supported, not verified, or no usable reason. It never decides the classification.

| Evidence | Classification | Rule |
| --- | --- | --- |
| Screenshot shows the value | TRUE | `S8_displayed_not_extracted` |
| First reading couldn't tell and the second look confirms the detector's text, or the second look and the structured data both confirm it | TRUE | `NL3_claim_confirmed` |
| Detector's text is in the page source and its section is closed | TRUE | `NL4_value_in_closed_section` |
| Absence explained on the page (out of stock, "No reviews yet") | FALSE | `S7_absent_confirmed` |
| Fully loaded page, and two readings find no value and no closed section (any attribute, price included) | FALSE | `NL10_absent_on_page` |
| Text is shown but doesn't count (team rule, other product, image) | FALSE | `NL2_text_not_attribute` |
| Bullet points without a bullet marker or list items (one plain paragraph), even when the detector calls it a list | FALSE | `NL13_no_bullet_markers` |
| Yes/no attribute reads "no" | FALSE | `NL1_flag_not_shown` |
| Zero reviews | FALSE | `NL11_no_reviews_yet` |
| Text only in the page source, readings disagree, closed section, structured data that could not be verified, page unfinished (including a screenshot that is 35% or more blank at the bottom) or not fully seen | manual | `NL5` to `NL9` |
| The detector saw the same text and rejected it (what the attribute means) | manual | `NL12_meaning_disputed` |

Team policy: if a fully loaded page doesn't have the attribute, the anomaly is false. Manual review is only for pages that didn't load and cases with real doubt.

Non-null samples never reach these rules. Two fixes are also limited to null samples so stored non-null results stay reproducible: the second stage re-reads the whole page for full-page attributes, and a GTIN or part of a composite product number read on the page no longer counts as an identity mismatch.

## JSON-LD (page source) check

Every sample, null and non-null, is also checked against the product JSON-LD (`script[type="application/ld+json"]`) in the HTML the crawler archived for the same crawl. Nothing is fetched from the retailer again. The JSON-LD adds to the screenshot; it never says a value was displayed.

- `src/core/evidence/jsonld.ts`: parses the scripts (several scripts, arrays, `@graph`, `@id` references, `hasVariant`, light repair of malformed JSON), finds the page's own product, and reads the attribute through `JSONLD_MAP`. Paths are tried on every product, so a new retailer needs no code. To support another property, add a line to the map.
- `src/core/rules/jsonld.ts`: the `J*` rules. They run after the screenshot rules. Without usable JSON-LD the screenshot decision is returned unchanged.
- `src/core/evidence/validation.ts`: the per-source validation status and the combined explanation.

A JSON-LD value only counts when the product matches (product number, URL or GTIN, or it is the only product and the name matches), the pack size doesn't contradict the known name, and the value means the attribute: `size: "18 ct"` is not a net quantity, a `weight` alone may be the shipping weight, "Buy X online at…" is not a description, a price of 0 is not a price. JSON-LD that contradicts itself is used only when the screenshot shows one of its values.

| Extracted | Screenshot | JSON-LD | Result | Rule |
| --- | --- | --- | --- | --- |
| null | not visible | value | TRUE | `J1_dom_only` |
| null | value | same value | TRUE | `S8`, or `J2_dom_and_screenshot` when the screenshot rules alone were unsure |
| wrong value | not visible | another value | TRUE | `J3_dom_value_differs` |
| value | not visible | same value | FALSE (only if it was manual before) | `J5_dom_match` |
| null | not visible | no value | FALSE when the screenshot rules prove the absence | `NL10`, `S7` |
| null | value | no value | TRUE | `S8` |
| any | value | a different value | manual, after one more look at the screenshot | `J4_dom_screenshot_conflict` |
| any (net quantity) | value | a different value | the JSON-LD is preferred: TRUE for null, FALSE when the crawler stored the JSON-LD value | `J6_dom_preferred` |
| null (price) | out of stock, price hidden | price | TRUE: `outOfStock` should be true and the price extracted too | `J1_dom_only` |

Net quantity to extract: the more specific of the JSON-LD and the page ("6 pk / 12 fl oz" over "12 fl oz"); the JSON-LD when they say equally much or differ. A size that only appears in the JSON-LD product name counts. The report has it as `Recommended Value` and `Recommended Value Source`.

The JSON-LD doesn't override these: a page that didn't load, shows an error or another product (manual); an extracted value that matches the screenshot (false); long texts that are only worded differently. Availability, seller, variants and video are reported but don't decide: `outOfStock` follows the page, because JSON-LD often still says InStock. `J*` decisions are capped at 79 and need engineer approval.

`npm run dom:check -- --upload 4 > dom-check.csv` lists what these rules would change for samples that were already investigated. It uses the stored screenshot readings, makes no vision calls and writes nothing to the database.

## Decision engine (compare-v3)
The classification compares two values of the **same crawl**: the value the crawler extracted on the anomaly date, and the value visible on the screenshot captured for that crawl. Same product, same attribute, same date.

| Evidence | Classification | Rule |
| --- | --- | --- |
| Extracted value matches the screenshot | FALSE | `S6_match` |
| Screenshot shows a value, extraction is NULL / empty | TRUE (extraction failure) | `S8_displayed_not_extracted` |
| Extracted value differs from the screenshot, or isn't a valid value | TRUE (incorrect extraction) | `S9_value_mismatch`, `S9_extracted_unparseable` |
| Value extracted, but the screenshot shows none (e.g. loyalty points) | TRUE (incorrect extraction) | `S10_extracted_not_displayed` |
| Both absent and the screenshot shows why (out of stock, "No reviews yet") | FALSE (legitimate website state) | `S7_absent_confirmed` |
| Both absent, nothing on the page explains it | manual | `S7b_absent_unexplained` |
| No anomaly-date screenshot / screenshot from another day | manual (price: archive fallback) | `S0_*` |
| Different product on the screenshot or in docs_json / identity not established | manual | `S1_*` |
| Error page, not loaded, overlay | manual + retry | `S2_*`, `S3_*` |
| Attribute unreadable on the screenshot | manual | `S4_*` |
| No extracted value recorded for the anomaly-date crawl | manual | `S5_extracted_unknown` |

Where the two values come from (`anomalyDateEvidence` in `src/agents/rootCause.ts`):
- **Screenshot:** the Hub evidence crawl's own screenshot. If the evidence has no screenshot link, a Databricks crawl record of the same day. Never the first-failure or latest screenshot.
- **Extracted value:** the as-of Databricks row of that crawl → docs_json of that crawl (not if re-extracted more than 1 h later) → the Hub evidence value (non-null issues) → NULL for null-issues (the Hub flagged the stored value as null). The source is recorded with the value.
- The vision model reads the screenshot **blind** (it isn't told the crawler's value) and reports `value_state` DISPLAYED / ABSENT / UNREADABLE plus what shows an absence. The comparison happens in code.

Normalisation (`src/core/compare/values.ts`): prices are compared numerically per currency (`€10,99` = `10.99 EUR`; `10.990` = `10.99` because a trailing-zero 3-decimal value also has a decimal reading; `1.125€` stays 1125). Availability: `OUT OF STOCK` = `OUT_OF_STOCK`; a crawler NULL means "not flagged out of stock". Ratings within 0.05; review counts exactly.

Supporting evidence never changes a conclusive comparison: history, screenshots A/C, availability and retailer rules (`src/core/config/rules.ts`) only add confidence and explain the root cause (e.g. LEGITIMATE_VALUE_CHANGE when the previous value differs).

Confidence (`scoreComparison` in `src/core/confidence.ts`): identity 25 (15 without the screenshot), anomaly-date screenshot loaded 15, value read 30 (15 for an unexplained absence), extracted value from the same crawl 15 (Hub evidence 10, inferred 5), supporting facts up to 15. A same-crawl fact that disagrees with the screenshot costs 10 and blocks automation. **AUTO-eligible:** score ≥ 80, identity confirmed on the screenshot, same-date screenshot loaded, same-crawl extracted value, no contradictions. Otherwise APPROVAL.

Fallback (price only, when the screenshot can't be analysed): the crawler's archived page of the same crawl (`N*` rules), capped at 79 (approval only). Here an out-of-stock missing price still needs a confirmed retailer rule, because nothing visual confirms it.

Second stage (`src/agents/reinvestigate.ts`): only for manual decisions with an open question. It reads the archived page of the anomaly-date crawl, and with a real vision model re-reads the anomaly-date screenshot with a targeted question.

Structured output: `GET /api/anomalies/:id/comparison` returns the comparison record (anomaly, productNo, attribute, timestamp, extracted value and source, screenshot value and state, validity, identity, normalised values, result, final classification, root cause, explanation, confidence).

## Anomaly Hub actions
- Writes use `POST /api/anomalies/{id}/review-signal`, one sample at a time: `{occurrence_id, evidence_index, verdict, fpReason, scope_type: "generic"}`. This was verified in anomaly-feedback-app origin/main on 2026-12-01; the deployed Hub may differ.
- `PUT sample-classifications` isn't used, because it replaces the whole array. `POST classify` isn't used either: it only accepts deterministic anomalies and closes the anomaly.
- `HUB_ACTION_MODE`:
  - `SHADOW` (default): recommend only.
  - `APPROVAL`: an engineer approves each action.
  - `AUTO`: AUTO-eligible decisions are submitted, and the rest wait for approval.
- Writes need `HUB_SESSION_TOKEN`.
- Safety:
  - one action per sample and verdict;
  - an audit trail in `hub_action_events`;
  - checks before each write: the sample is unchanged in the Hub, identity is established, no engineer label exists on the sample, and the anomaly isn't reviewed the other way;
  - retries on 5xx/429 only.
- An action is **CONFIRMED** only when the Hub's response echoes the same sample, verdict and reason. There's no GET for review signals, so that response is the only confirmation available.
- Known implications:
  - Signals are recorded as `reviewed_by` the owner of the session token. A service identity is needed before AUTO mode.
  - The upsert replaces any existing signal on the sample, including an engineer's, and no API reads signals back. Until the Hub offers a read endpoint or protects human signals, the tool skips every anomaly with a review status or feedback.
  - The rule-synthesis-service consumes false-positive signals on detail + null-issues anomalies, so AI false positives feed automatic rule generation downstream.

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

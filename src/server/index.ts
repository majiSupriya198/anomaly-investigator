// Server entry. Binds to localhost only; credentials stay in the server process (.env), never sent to the browser.
import 'dotenv/config';
import path from 'node:path';
import { existsSync } from 'node:fs';
import express from 'express';
import { HubClient } from '../integrations/hub.js';
import { DatabricksSource } from '../integrations/databricks.js';
import { createVisionProvider } from '../integrations/visionFactory.js';
import { DbxHistorySource, PocSnapshotHistorySource } from '../agents/historySource.js';
import { sampleKeyString } from '../core/types.js';
import { openDb } from './db.js';
import { Worker } from './queue.js';
import { createApp } from './app.js';
import { HubHttpWriter } from '../integrations/hubWriter.js';
import { actionMode, HubActionWorker } from './hubActions.js';

const DATA = process.env.DATA_DIR ?? '.data';
const db = openDb(path.join(DATA, 'investigator.db'));
const hub = new HubClient(process.env.HUB_BASE_URL ?? 'https://anomaly-hub.ef.uk.com', process.env.HUB_SESSION_TOKEN || undefined);
const history = process.env.HISTORY_SOURCE === 'poc-snapshot' ? new PocSnapshotHistorySource() : new DbxHistorySource(() => DatabricksSource.fromEnv());
if (process.env.HISTORY_SOURCE === 'poc-snapshot') console.warn('[history] HISTORY_SOURCE=poc-snapshot — using Databricks rows saved by the POC run (offline, POC samples only).');
const vision = createVisionProvider();
console.log(`[vision] provider=${vision.name}`);
if (vision.name === 'mock') console.warn('[vision] No vision key set (GEMINI_API_KEY or ANTHROPIC_API_KEY) — no screenshot analysis. Decisions rely on the archived page and structured data and are capped at 79 (approval only, never auto).');
const today = () => new Date().toISOString().slice(0, 10);

const worker = new Worker(db, {
  hub, history, vision, get today() { return today(); },
  cropDir: (k) => path.join(DATA, 'crops', sampleKeyString(k).replace(/\//g, '_')),
}, Number(process.env.WORKER_CONCURRENCY ?? 2)).start();

const hubBase = process.env.HUB_BASE_URL ?? 'https://anomaly-hub.ef.uk.com';
const writer = new HubHttpWriter(hubBase, process.env.HUB_SESSION_TOKEN || undefined);
const mode = actionMode();
new HubActionWorker(db, hub, writer, mode).start();
console.log(`[hub-action] mode=${mode}${mode === 'SHADOW' ? ' (recommendations only; no Hub writes)' : ''}${mode !== 'SHADOW' && !writer.configured ? ' — WARNING: HUB_SESSION_TOKEN missing, submissions will fail' : ''}`);
const app = createApp({ db, hub, history, today, worker, writer, actionMode: mode });
const webDist = path.resolve('dist/web');
if (existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(webDist, 'index.html')));
}
const port = Number(process.env.API_PORT ?? 8787);
app.listen(port, '127.0.0.1', () => console.log(`[server] http://127.0.0.1:${port}  (Databricks/GCS read-only; Hub writes: ${mode}; vision=${vision.name})`));

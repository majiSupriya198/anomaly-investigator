// Orchestrates the agents for one sample. Each agent is independent and replaceable (Hub, SQL, vision are injected).
import type { SampleKey } from '../core/types.js';
import type { Decision } from '../core/rules/price.js';
import type { HubSource } from '../integrations/hub.js';
import type { VisionProvider } from '../integrations/vision.js';
import type { HistoryRowSource } from './historySource.js';
import { investigationAgent, type SampleContext } from './investigation.js';
import { historyAgent, type HistoryFindings } from './history.js';
import { screenshotAgent, type ScreenshotFindings } from './screenshots.js';
import { productIdAgent, type ProductIdFindings } from './productId.js';
import { rootCauseAgent } from './rootCause.js';
import type { AgentRun } from './envelope.js';

export const PIPELINE_VERSION = 'price-v1';
export const IN_SCOPE_ATTRIBUTES = new Set(['extract.price']);

export interface PipelineDeps { hub: HubSource; history: HistoryRowSource; vision: VisionProvider; today: string; cropDir: (key: SampleKey) => string; gcs?: boolean }

export interface InvestigationOutcome {
  status: 'COMPLETED' | 'OUT_OF_SCOPE' | 'FAILED';
  context: SampleContext | null;
  history: HistoryFindings | null;
  screenshots: ScreenshotFindings | null;
  product: ProductIdFindings | null;
  decision: Decision | null;
  runs: AgentRun<unknown, unknown>[];
  error?: string;
}

export async function investigate(deps: PipelineDeps, key: SampleKey): Promise<InvestigationOutcome> {
  const runs: AgentRun<unknown, unknown>[] = [];
  const out: InvestigationOutcome = { status: 'FAILED', context: null, history: null, screenshots: null, product: null, decision: null, runs };

  const inv = await investigationAgent(deps.hub, key); runs.push(inv);
  if (!inv.data) return { ...out, error: inv.errors.join('; ') };
  const ctx = (out.context = inv.data);
  if (!IN_SCOPE_ATTRIBUTES.has(ctx.attribute)) return { ...out, status: 'OUT_OF_SCOPE' };

  const hist = await historyAgent(deps.history, ctx, deps.today, { gcs: deps.gcs }); runs.push(hist);
  out.history = hist.data;
  const shots = out.history?.screenshots ?? { A: null, B: { url: (ctx.evidence.url ?? ctx.evidence.gather_screenshot_url ?? null) as string | null, ts: ctx.anchor, value: ctx.evidence.attribute_value ?? null }, C: null };

  const sc = await screenshotAgent(deps.vision, ctx, shots, deps.cropDir(key)); runs.push(sc);
  out.screenshots = sc.data;
  const pid = await productIdAgent(ctx, sc.data); runs.push(pid);
  out.product = pid.data;
  const rc = await rootCauseAgent(ctx, out.history, out.screenshots, out.product); runs.push(rc);
  out.decision = rc.data;
  return { ...out, status: rc.data ? 'COMPLETED' : 'FAILED', error: rc.errors.join('; ') || undefined };
}

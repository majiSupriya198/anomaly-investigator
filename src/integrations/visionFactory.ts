// Picks the vision provider from the environment. VISION_PROVIDER = anthropic | gemini | mock;
// unset → Anthropic if ANTHROPIC_API_KEY is set, else Gemini if GEMINI_API_KEY is set, else mock.
import { ClaudeVisionProvider, MockVisionProvider, type VisionProvider } from './vision.js';
import { GeminiVisionProvider } from './geminiVision.js';

export type VisionChoice = 'anthropic' | 'gemini' | 'mock';

export function chooseVisionProvider(env: NodeJS.ProcessEnv = process.env): { choice: VisionChoice; reason: string } {
  const wanted = (env.VISION_PROVIDER ?? '').trim().toLowerCase();
  if (wanted) {
    if (wanted !== 'anthropic' && wanted !== 'gemini' && wanted !== 'mock') throw new Error(`VISION_PROVIDER must be anthropic, gemini or mock (got "${wanted}")`);
    if (wanted === 'anthropic' && !env.ANTHROPIC_API_KEY) throw new Error('VISION_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set');
    if (wanted === 'gemini' && !env.GEMINI_API_KEY) throw new Error('VISION_PROVIDER=gemini but GEMINI_API_KEY is not set');
    return { choice: wanted, reason: 'VISION_PROVIDER' };
  }
  if (env.ANTHROPIC_API_KEY) return { choice: 'anthropic', reason: 'ANTHROPIC_API_KEY set' };
  if (env.GEMINI_API_KEY) return { choice: 'gemini', reason: 'GEMINI_API_KEY set' };
  return { choice: 'mock', reason: 'no vision key set' };
}

export function createVisionProvider(env: NodeJS.ProcessEnv = process.env): VisionProvider {
  const { choice } = chooseVisionProvider(env);
  if (choice === 'anthropic') return new ClaudeVisionProvider();
  if (choice === 'gemini') return new GeminiVisionProvider({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || undefined, baseUrl: env.GEMINI_BASE_URL || undefined });
  return new MockVisionProvider();
}

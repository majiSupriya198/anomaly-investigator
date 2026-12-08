// npm run vision:check [-- --list] — verifies the configured vision provider can be reached and can generate.
// Prints no secrets. The generation test uses a few tokens.
import 'dotenv/config';
import { chooseVisionProvider } from '../src/integrations/visionFactory.js';
import { GeminiVisionProvider } from '../src/integrations/geminiVision.js';

const { choice, reason } = chooseVisionProvider();
console.log(`[vision] provider=${choice} (${reason})`);
if (choice === 'mock') { console.log(reason === 'VISION_PROVIDER' ? '[vision] VISION_PROVIDER=mock: screenshot analysis is off. Remove that line from .env to use your key.' : '[vision] No key configured: set GEMINI_API_KEY (or ANTHROPIC_API_KEY) in .env.'); process.exit(1); }
if (choice === 'anthropic') { console.log('[vision] Anthropic is selected; this check covers Gemini only. Set VISION_PROVIDER=gemini to test Gemini.'); process.exit(0); }

const g = new GeminiVisionProvider();
const showModels = async () => {
  const models = await g.listModels().catch(() => [] as string[]);
  const vision = models.filter((m) => /^gemini-/.test(m) && !/tts|image|audio|live|embed/i.test(m));
  if (vision.length) console.log(`[vision] Models this key can call:\n  ${vision.join('\n  ')}\n[vision] Set GEMINI_MODEL in .env to one of them.`);
};
try {
  if (process.argv.includes('--list')) { await showModels(); process.exit(0); }
  const meta = await g.check();
  if (!meta.ok) {
    console.log(`[vision] FAILED: HTTP ${meta.status} for model ${meta.model}${meta.message ? ` — ${meta.message}` : ''}`);
    if (meta.status === 400 || meta.status === 401 || meta.status === 403) console.log('[vision] The key was rejected or lacks access to the Generative Language API.');
    if (meta.status === 404) await showModels();
    process.exit(1);
  }
  const p = await g.probe();
  if (!p.ok) {
    console.log(`[vision] FAILED: key accepted, but model ${meta.model} can't generate: HTTP ${p.status}${p.message ? ` — ${p.message}` : ''}`);
    await showModels();
    process.exit(1);
  }
  console.log(`[vision] OK: key accepted, model ${meta.model}${meta.displayName ? ` (${meta.displayName})` : ''} generates${meta.inputTokenLimit ? `, input limit ${meta.inputTokenLimit} tokens` : ''}.`);
} catch (e) { console.log(`[vision] FAILED: ${(e as Error).message}`); process.exit(1); }

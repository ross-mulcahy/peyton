import { readBuildInfo } from '../lib/build-info.mjs';
import { evaluationFingerprint } from './prompt-eval-state.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { offlineConfig } from '../evals/config.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)),
  output = resolve(root, '.cache/evals');
if (process.argv.slice(2).length)
  throw Error('This runner is offline only. It accepts no providers, API keys, live flags or external configuration.');
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_CONFIG_DIR = resolve(output, 'promptfoo');
process.env.PROMPTFOO_CACHE_ENABLED = 'false';
for (const key of Object.keys(process.env))
  if (/(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY)$/.test(key)) delete process.env[key];
await mkdir(output, { recursive: true });
const { evaluate } = await import('promptfoo');
const result = await evaluate(offlineConfig(), { cache: false, maxConcurrency: 1 });
const summary = await result.toEvaluateSummary();
const report = {
  release: readBuildInfo(root),
  evaluationSha256: await evaluationFingerprint(root),
  mode: 'offline-contract-replay',
  modelCalls: 0,
  costUsd: 0,
  limitations:
    'Replays synthetic acceptable and unsafe responses through the current prompt builder and graders. This does not test whether a live model will follow the prompt.',
  ...summary
};
await writeFile(resolve(output, 'offline-results.json'), JSON.stringify(report, null, 2) + '\n');
console.log(
  JSON.stringify({
    mode: report.mode,
    modelCalls: 0,
    costUsd: 0,
    stats: summary.stats,
    report: resolve(output, 'offline-results.json')
  })
);
if (summary.stats.failures || summary.stats.errors) process.exitCode = 1;

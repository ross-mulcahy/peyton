// Outcome benchmark runner.
//   npm run eval:outcome                      self-check: every task fails untouched and passes with its reference solution,
//                                             then runs through the real queue with a scripted worker. No model calls.
//   npm run eval:outcome -- --live            real Codex runs through Peyton's queue (uses your ChatGPT allowance)
//     --repeats 3 --tasks a,b --model <id> --effort medium --compare <report.json> --keep
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createApp } from '../server.mjs';
import { readBuildInfo } from '../lib/build-info.mjs';
import { skillPolicyVersion } from '../lib/worker-skills.mjs';
import {
  loadTasks,
  validateTasks,
  runTrial,
  summarize,
  compareReports,
  referenceWorker,
  plainCommandImpl,
  outcomeSuiteVersion
} from '../evals/outcome.mjs';

const root = fileURLToPath(new URL('../', import.meta.url)),
  output = resolve(root, '.cache/evals');
const { values } = parseArgs({
  options: {
    live: { type: 'boolean', default: false },
    repeats: { type: 'string', default: '' },
    tasks: { type: 'string', default: '' },
    model: { type: 'string', default: '' },
    effort: { type: 'string', default: 'medium' },
    compare: { type: 'string', default: '' },
    keep: { type: 'boolean', default: false },
    'max-minutes': { type: 'string', default: '' },
    'max-trials': { type: 'string', default: '60' }
  }
});
const repeats = Number(values.repeats || (values.live ? 3 : 1)),
  maxTrials = Number(values['max-trials']);
if (!Number.isInteger(maxTrials) || maxTrials < 1 || maxTrials > 100)
  throw Error('Use --max-trials between 1 and 100.');
const maxMinutes = values['max-minutes'] ? Number(values['max-minutes']) : null;
if (maxMinutes !== null && (!Number.isFinite(maxMinutes) || maxMinutes <= 0 || maxMinutes > 180))
  throw Error('Use --max-minutes greater than zero and at most 180.');
const deadline = maxMinutes === null ? Infinity : Date.now() + maxMinutes * 60000;
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 5) throw Error('Use --repeats between 1 and 5.');
for (const key of Object.keys(process.env))
  if (/(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY)$/.test(key)) delete process.env[key];

const tasks = await loadTasks(
  undefined,
  values.tasks
    ? values.tasks
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : []
);
if (tasks.length * repeats > maxTrials)
  throw Error(`${tasks.length * repeats} trials exceeds --max-trials ${maxTrials}.`);
const problems = await validateTasks(tasks);
if (problems.length) {
  console.error('Invalid benchmark tasks:\n' + problems.join('\n'));
  process.exit(1);
}

// Peyton's sandboxed check adapter needs macOS. Elsewhere the self-check runs checks without a sandbox.
const verificationOptions = process.platform === 'darwin' && values.live ? {} : { commandImpl: plainCommandImpl };
if (values.live && process.platform !== 'darwin')
  throw Error('Live outcome runs need macOS, where Peyton sandboxes project checks.');
const trials = [];
let budgetExceeded = false;
trialsLoop: for (let round = 1; round <= repeats; round++)
  for (const task of tasks) {
    if (Date.now() >= deadline) {
      budgetExceeded = true;
      break trialsLoop;
    }
    const trial = await runTrial({
      task,
      createApp,
      verificationOptions,
      model: values.model,
      effort: values.effort,
      keep: values.keep,
      timeoutMs: Math.min(25 * 60000, Math.max(1, deadline - Date.now())),
      ...(values.live
        ? {}
        : { workers: { codex: referenceWorker(task) }, checkCodex: async () => ({ available: true }) })
    });
    trials.push({ round, ...trial });
    console.log(
      `${trial.success ? 'PASS' : 'FAIL'} ${task.id} #${round} ${(trial.durationMs / 1000).toFixed(1)}s${trial.error ? ' error: ' + trial.error : ''}${trial.grade?.length ? ' ' + trial.grade.join('; ') : ''}`
    );
  }

const report = {
  suite: outcomeSuiteVersion,
  mode: values.live ? 'live' : 'self-check',
  modelCalls: values.live ? 'codex' : 0,
  release: readBuildInfo(root),
  skillPolicyVersion,
  model: values.model || 'account default',
  effort: values.effort,
  repeats,
  budget: {
    maxTrials,
    maxMinutes,
    plannedTrials: tasks.length * repeats,
    completedTrials: trials.length,
    exhausted: budgetExceeded || Date.now() >= deadline || trials.length < tasks.length * repeats
  },
  platform: process.platform,
  startedAt: new Date(Date.now() - trials.reduce((n, t) => n + t.durationMs, 0)).toISOString(),
  summary: summarize(trials, repeats),
  trials,
  limitations: values.live
    ? 'Synthetic tasks in small Node repositories. Measures this Peyton build, prompt, skills and model together; it does not predict results on other kinds of projects.'
    : 'Scripted reference worker. Validates tasks, grading and the queue path only; it says nothing about model quality.'
};
await mkdir(output, { recursive: true });
const file = resolve(output, `outcome-${report.mode}-${Date.now()}.json`);
await writeFile(file, JSON.stringify(report, null, 2) + '\n');
await writeFile(resolve(output, `outcome-${report.mode}-latest.json`), JSON.stringify(report, null, 2) + '\n');
const s = report.summary;
console.log(
  `\npass^${repeats} ${(s.passHatK * 100).toFixed(0)}% · pass@1 ${(s.passAt1 * 100).toFixed(0)}% · false completions ${(s.falseCompletionRate * 100).toFixed(0)}% · claim-check failures ${s.claimCheckFailures} · fix loops ${s.fixLoops} · tokens ${s.tokens} · ${s.minutes} min\nReport: ${file}`
);
if (values.compare) {
  const regressions = compareReports(JSON.parse(await readFile(resolve(values.compare), 'utf8')), report);
  if (regressions.length) {
    console.error('Regression against ' + values.compare + ':\n' + regressions.join('\n'));
    process.exitCode = 1;
  }
}
if (!values.live && s.passAt1 < 1) process.exitCode = 1;
if (report.budget.exhausted) {
  console.error('Evaluation time budget exhausted; the planned comparison is incomplete.');
  process.exitCode = 1;
}

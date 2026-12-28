import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSteps,
  stepCriteria,
  stepIds,
  priorReads,
  stepPrompt,
  assertStepReview,
  discoveryLimit,
  combinedCounters
} from '../lib/build-steps.mjs';
import { recordToolEfficiency, toolEfficiencyReport } from '../lib/tool-efficiency.mjs';
import { verificationStamp } from '../lib/autonomy.mjs';
import { missionTokens } from '../lib/mission-budget.mjs';

const root = '/fixture';
const ticket = {
  id: 'a',
  revision: 2,
  requirements: 'Store inventory',
  title: 'Save stock',
  acceptance: '1) Store rows. 2) Never leak notes. 3) Test local launch.'
};
const project = {
  id: 'p',
  localWorkers: true,
  projectFolder: '/original',
  path: root,
  folderAccess: { mode: 'read-write', path: root },
  testProfile: { enabled: true, sources: ['stock.py', '.env/secret.py'] }
};
const run = {
  id: 'b',
  allowEdits: true,
  type: 'execute',
  missionId: 'm',
  tokenAllowance: 400000,
  projectId: 'p',
  ticketId: 'a',
  phaseId: 'build',
  revision: 2,
  context: { ticket, project }
};
const mission = {
  runId: 'm',
  status: 'running',
  offlineRecovery: true,
  limits: { localWorkers: true, subscriptionOnly: true },
  ticketIds: ['a'],
  startedAt: '2026'
};
const sha = 'a'.repeat(40);
const baseline = {
  root,
  files: new Map([
    ['stock.py', Buffer.from('def lookup():\n    return "private content"\ndef password(): pass')],
    ['.env/secret.py', Buffer.from('def read(): pass')]
  ])
};
const previous = {
  ...run,
  id: 'old',
  sourceCheckpoint: { sha, changed: false },
  activityLedger: { commands: [{ command: "sed -n '1,3p' stock.py", exitCode: 0 }] },
  usage: { inputTokens: 110000, outputTokens: 1000, cachedInputTokens: 100000 }
};
const event = (itemId, text) => ({
  type: 'command_execution',
  itemId,
  status: 'completed',
  text,
  exitCode: 0,
  outputBytes: 1000
});
test('quoted, disjoint, nested and chained ranges count repeats within each run', () => {
  let measured = null;
  const events = [
    event('a', `/bin/zsh -lc "sed -n '1,100p;201,300p' stock.py"`),
    event('b', `rg -n 'rows' stock.py && sed -n '51,250p' stock.py`),
    event('c', 'head -n 40 stock.py')
  ];
  for (const e of [...events, ...events]) measured = recordToolEfficiency(measured, e, root);
  const [read] = measured.reads;
  assert.deepEqual(read.ranges, [[1, 300]]);
  assert.equal(read.requested, 440);
  assert.equal(read.overlap, 140);
  assert.equal(discoveryLimit({ commands: 6, overlap: 120 }, measured), 'Repeated source reads');
  const report = toolEfficiencyReport([{ projectId: 'p', toolEfficiency: measured }]);
  assert.equal(report.reads[0].overlap, 140);
  assert.equal(report.completed, 3);
});
test('unsafe commands, failed reads, and unrelated paths cannot feed an investigation', () => {
  const commands = [
    'cat ../hidden',
    'cat /tmp/config',
    'cat .env',
    'cat ~/.ssh/id_rsa',
    "sed -n '1,20p' $(pwd)",
    'cat secret.pem',
    'cat a | cat b',
    'cat a > b'
  ].map(command => ({ command, exitCode: 0 }));
  commands.push({ command: 'cat stock.py', exitCode: 1 });
  assert.deepEqual(priorReads({ activityLedger: { commands } }, root), []);
});
test('preserve owner mappings and ambiguous lists, require complete evidence for a sequential list', () => {
  assert.deepEqual(stepCriteria(ticket, project.testProfile), [
    '1) Store rows.',
    '2) Never leak notes.',
    '3) Test local launch.'
  ]);
  assert.deepEqual(stepIds(ticket, { acceptanceChecks: [{ criterion: ticket.acceptance }] }), []);
  assert.deepEqual(stepIds({ ...ticket, acceptance: '1) Read 2) Write 4) Finish' }), []);
  const ids = stepIds(ticket);
  const criteria = ids.map(id => ({ id, status: 'met', evidence: 'observed' }));
  assert.doesNotThrow(() => assertStepReview(ids, { criteria }));
  assert.throws(() => assertStepReview(ids, { criteria: [criteria[0], criteria[1], criteria[1]] }));
  assert.throws(() => assertStepReview(ids, { criteria: criteria.slice(1) }));
  const review = {
    type: 'review',
    ticketId: 'a',
    revision: 2,
    id: 'r',
    status: 'succeeded',
    reviewOf: { buildRunIds: ['b'], steps: ids },
    review: { criteria, verdict: 'approve' }
  };
  const history = [
    {
      ...run,
      status: 'succeeded',
      activityLedger: { files: ['stock.py'] },
      buildSteps: { ids },
      claimCheck: { passed: true },
      result: { outcome: 'completed' }
    },
    {
      type: 'verification',
      id: 'v',
      ticketId: 'a',
      revision: 2,
      status: 'succeeded',
      postBuild: { buildRunId: 'b' },
      report: { passed: true, checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 1 } }] }
    },
    review
  ];
  assert.ok(verificationStamp(ticket, history));
  criteria[1].status = 'unclear';
  assert.equal(verificationStamp(ticket, history), null);
});
test('rebuild locations only at matching revision, ticket, copy and checkpoint, with cache-aware planning', () => {
  const prepare = (old, scope = mission) => buildSteps(run, scope, baseline, sha, [old], [old]);
  const steps = prepare(previous);
  assert.equal(steps.from, 'old');
  assert.equal(steps.commands, 4);
  assert.equal(steps.forecast.priorFresh, 11000);
  assert.equal(steps.forecast.priorCached, 100000);
  assert.match(stepPrompt(steps), /lookup@1/);
  assert.doesNotMatch(JSON.stringify(steps), /private content|password|secret/);
  for (const patch of [
    { revision: 3 },
    { ticketId: 'b' },
    { sourceCheckpoint: { sha: 'b'.repeat(40) } },
    { context: { ticket, project: { ...project, path: '/elsewhere' } } }
  ]) {
    const other = prepare({ ...previous, ...patch });
    assert.equal(other.from, undefined);
    assert.doesNotMatch(stepPrompt(other), /lookup@1/);
  }
  assert.equal(prepare(previous, { ...mission, offlineRecovery: false }), undefined);
  assert.equal(prepare({ ...previous, usage: { inputTokens: 1000, outputTokens: 200 } }).commands, 6);
});
test('cost after a redirect includes every cached and fresh token, including when cache telemetry is missing', () => {
  const usage = combinedCounters(previous.usage, {
    input_tokens: 10000,
    output_tokens: 1000,
    cached_input_tokens: 4000
  });
  assert.deepEqual(usage, { input_tokens: 120000, output_tokens: 2000, cached_input_tokens: 104000 });
  assert.equal(missionTokens(mission, [{ ...run, startedAt: '2026-02', events: [{ type: 'usage', usage }] }]), 122000);
  assert.equal(
    combinedCounters(previous.usage, { input_tokens: 10000, output_tokens: 1000 }).cached_input_tokens,
    undefined
  );
  assert.equal(
    discoveryLimit({ commands: 4, overlap: 120 }, { reads: [], completed: 4, outputBytes: 36000 }),
    'Exploration budget reached'
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessTestChanges, testRunSignal } from '../lib/test-integrity.mjs';
import { runVerification } from '../lib/verification.mjs';
import { validateRiskProbe } from '../lib/risk-first.mjs';
import { containedFailure, localCheckFailure } from '../lib/failure-scope.mjs';
import { learningProposals, createLearningProposals } from '../lib/learning-proposals.mjs';
import { recordToolEfficiency, toolEfficiencyReport } from '../lib/tool-efficiency.mjs';
import { createStore } from '../lib/store.mjs';
import { buildPrompt, codexActivity } from '../lib/workers.mjs';
import { createAutopilot } from '../lib/autopilot.mjs';
import { regressionProof } from '../lib/regression-proof.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { plainCommandImpl } from '../evals/outcome.mjs';
import { learningMarkup } from '../public/learning.js';
import { learningLedger } from '../lib/learning-ledger.mjs';

const bytes = text => Buffer.from(text);
async function scratch(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-practices-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test('test integrity blocks new focus while preserving intentional skips as warnings', () => {
  const inspect = (before, after) =>
    assessTestChanges([{ path: 'test/a.test.js', before: bytes(before), after: bytes(after) }]);
  assert.equal(inspect("test('a',()=>assert.ok(true))", "test.only('a',()=>assert.ok(true))").passed, false);
  assert.equal(
    inspect('', "// test.only('example')\ntest('it.only is prose',()=>expect(true).toBe(true))").passed,
    true
  );
  assert.equal(inspect("test.only('a',()=>{})", "test.only('a',()=>{})").findings.length, 0);
  const skipped = inspect("test('a',()=>assert.ok(true))", "test.skip('a',()=>{})");
  assert.equal(skipped.passed, true);
  assert.deepEqual(
    skipped.findings.map(f => f.kind),
    ['skipped_test', 'removed_assertions']
  );
  assert.equal(
    assessTestChanges([{ path: 'test/a.test.js', before: bytes('test()'), after: null }]).findings[0].kind,
    'deleted_test'
  );
});

test('test counts distinguish explicit empty runs, mixed suites and unknown output', () => {
  for (const log of [
    '# tests 0',
    'No test files found',
    '0 passing',
    'collected 0 items',
    'running 0 tests',
    'Tests: 0 total'
  ])
    assert.equal(testRunSignal(log).status, 'zero', log);
  assert.equal(testRunSignal('package: [no test files]\nother: 12 passed').status, 'observed');
  assert.equal(testRunSignal('# tests 3\n# pass 3').count, 3);
  assert.equal(testRunSignal('success').status, 'unknown');
  assert.equal(testRunSignal('ok 1 - ignored # SKIP\n# tests 1\n# pass 0\n# skipped 1').status, 'zero');
  assert.equal(testRunSignal('running 2 tests\ntest result: ok. 0 passed; 0 failed; 2 ignored;').status, 'zero');
  assert.equal(testRunSignal('Ran 2 tests in 0.001s\nOK (skipped=2)').status, 'zero');
  assert.equal(testRunSignal('Ran 2 tests in 0.001s\nOK (skipped=1)').count, 1);
  assert.equal(testRunSignal('ok example.org/project 0.002s').status, 'observed');
});

test('Peyton refuses a successful test command that reports zero tests', async t => {
  const root = await scratch(t);
  await writeFile(join(root, 'app.js'), 'export const value = 1;');
  const result = await runVerification({
    project: {
      path: root,
      testProfile: {
        version: 1,
        commands: [{ name: 'empty', kind: 'test', argv: ['node', '--test'] }],
        sources: ['app.js']
      }
    },
    outputDirectory: join(root, 'evidence'),
    signal: new AbortController().signal,
    onEvent() {},
    commandImpl: async () => ({ passed: true, exitCode: 0, log: '# tests 0' })
  });
  assert.equal(result.report.passed, false);
  assert.equal(result.report.checks[0].tests.status, 'zero');
  assert.match(result.report.checks[0].error, /no tests ran/);
});

test('a required risk probe cannot claim completion without an observed early command', () => {
  const result = {
    outcome: 'completed',
    riskProbe: { status: 'passed', evidence: 'API returns supported version.', command: 'node probe.js', exitCode: 0 }
  };
  assert.equal(validateRiskProbe(result, []).passed, false);
  assert.equal(validateRiskProbe(result, [{ command: 'node probe.js', exitCode: 0, beforeEdit: false }]).passed, false);
  assert.equal(validateRiskProbe(result, [{ command: 'node probe.js', exitCode: 0, beforeEdit: true }]).passed, true);
  assert.equal(
    validateRiskProbe(
      {
        outcome: 'blocked',
        riskProbe: { status: 'unavailable', evidence: 'No adapter.', command: '', exitCode: null }
      },
      []
    ).passed,
    true
  );
  const input = {
    type: 'execute',
    project: { permissions: [] },
    ticket: {
      id: 'a',
      title: 'Build',
      requirements: 'Keep exact scope.',
      acceptance: 'AC1: Exact observation.',
      riskFirst: 'Check the adapter supports export.',
      phases: [],
      questions: [],
      notes: []
    },
    phase: { name: 'Build' },
    allowEdits: true
  };
  const prompt = buildPrompt(input);
  assert.match(prompt, /RISK FIRST/);
  assert.match(prompt, /five minutes/);
  assert.match(prompt, /Keep exact scope/);
  assert.doesNotMatch(buildPrompt({ ...input, allowEdits: false }), /RISK FIRST:/);
});

test('learning proposals count incidents across tickets, require review and reject stale/repeated actions', async t => {
  const root = await scratch(t),
    store = createStore(join(root, 'data'));
  t.after(() => store.close());
  const project = store.put('projects', { id: 'p', workspace: 'work', path: '' });
  const a = store.newTicket(project, { title: 'A' }),
    b = store.newTicket(project, { title: 'B' });
  const run = (id, ticket) => ({
    id,
    ticketId: ticket.id,
    projectId: 'p',
    revision: 1,
    type: 'execute',
    status: 'failed',
    claimCheck: { passed: false },
    startedAt: new Date().toISOString()
  });
  const a1 = run('a1', a),
    a2 = run('a2', a),
    b1 = run('b1', b);
  assert.equal(learningProposals({ tickets: [a], runs: [a1, a2] }).length, 0);
  for (const r of [a1, a2, b1]) store.put('runs', r);
  const service = createLearningProposals(store),
    proposal = service.list('work')[0];
  assert.equal(proposal.sources.length, 2);
  assert.equal(service.list('personal').length, 0);
  assert.throws(() => service.act('p', proposal.id, { action: 'draft', fingerprint: 'old' }), /changed/);
  const draft = service.act('p', proposal.id, { action: 'draft', fingerprint: proposal.fingerprint }).ticket;
  assert.equal(draft.status, 'inbox');
  assert.equal(store.all('queue').length, 0);
  assert.equal(draft.learningSource.sources.length, 2);
  assert.equal(service.list('work')[0].status, 'drafted');
  assert.throws(
    () => service.act('p', proposal.id, { action: 'draft', fingerprint: proposal.fingerprint }),
    /already reviewed/
  );
  store.put('tickets', { ...draft, status: 'done' });
  assert.equal(service.list('work')[0].status, 'built');
});

function isolatedFailure() {
  const project = { id: 'p', workspace: 'work', path: '/project', isolation: 'ticket', autonomy: 'L3' };
  const ticket = {
    id: 'a',
    projectId: 'p',
    title: 'Failed task',
    workspace: 'work',
    revision: 1,
    status: 'ready',
    phases: [{ id: 'phase', name: 'Build', status: 'pending' }],
    questions: [],
    dependencies: [],
    workCopy: { status: 'active', folder: '/project', path: '/copies/a' }
  };
  const run = {
    id: 'r',
    ticketId: 'a',
    projectId: 'p',
    revision: 1,
    status: 'failed',
    failureKind: 'test_integrity',
    context: { project: { path: '/copies/a', projectFolder: '/project' }, ticket: structuredClone(ticket) }
  };
  return { project, ticket, run };
}
test('failure containment requires a current identity and a Peyton-owned local cause', () => {
  const { project, ticket, run } = isolatedFailure();
  assert.equal(containedFailure(run, ticket, project), true);
  for (const changed of [
    { status: 'cancelled' },
    { failureKind: 'unknown' },
    { revision: 2 },
    { appConnector: {} },
    { context: { project: { path: '/project' } } }
  ])
    assert.equal(containedFailure({ ...run, ...changed }, ticket, project), false);
  assert.equal(containedFailure(run, ticket, { ...project, isolation: 'shared' }), false);
  assert.equal(
    localCheckFailure({ checks: [{ kind: 'test', passed: false, exitCode: 1, logTail: 'assert failed' }] }),
    true
  );
  assert.equal(
    localCheckFailure({ checks: [{ kind: 'test', passed: false, exitCode: 1, logTail: 'Sandbox permission denied' }] }),
    false
  );
});

test('autopilot continues an independent queued ticket after a confined failure, but stops on unknown failure', async t => {
  for (const local of [true, false]) {
    const root = await scratch(t),
      store = createStore(join(root, 'data'));
    t.after(() => store.close());
    const { project, ticket, run } = isolatedFailure();
    store.put('projects', project);
    store.put('tickets', ticket);
    store.put('tickets', { ...ticket, id: 'b', title: 'Independent', workCopy: null });
    store.put('runs', { ...run, failureKind: local ? run.failureKind : 'unknown' });
    const jobs = [
      { id: 'qa', ticketId: 'a', status: 'paused', waitingOn: 'failure', activeRunId: 'r', reason: 'Failed' },
      { id: 'qb', ticketId: 'b', status: 'queued' }
    ];
    for (const job of jobs) store.put('queue', job);
    store.put('local_settings', {
      id: 'autopilot:p',
      projectId: 'p',
      runId: 'mission',
      status: 'running',
      startedAt: new Date().toISOString(),
      ticketIds: ['a', 'b'],
      limits: { maxMinutes: 60, maxTokens: 10000 }
    });
    const queue = {
      list: () => store.all('queue'),
      current: id => store.all('queue').find(j => j.ticketId === id),
      kick() {}
    };
    const autopilot = createAutopilot({ store, queue, notify() {} });
    autopilot.check('p');
    autopilot.close();
    assert.equal(store.get('local_settings', 'autopilot:p').status, local ? 'running' : 'stopped');
    assert.equal(store.get('queue', 'qb').status, local ? 'queued' : 'paused');
    assert.equal(store.get('queue', 'qa').status, 'paused');
  }
});

test('tool measurements deduplicate completed events and never retain output bodies or external paths', () => {
  const event = codexActivity({
    type: 'item.completed',
    item: {
      id: 'c',
      type: 'command_execution',
      status: 'completed',
      command: 'cat src/Case.js',
      exit_code: 0,
      aggregated_output: 'x'.repeat(33000)
    }
  });
  assert.equal(event.outputBytes, 33000);
  assert.equal(event.aggregated_output, undefined);
  let state = recordToolEfficiency(null, event, '/project');
  state = recordToolEfficiency(state, event, '/project');
  state = recordToolEfficiency(state, { ...event, itemId: 'outside', text: 'cat /private/secret.js' }, '/project');
  state = recordToolEfficiency(state, { ...event, itemId: 'sensitive', text: 'cat .env' }, '/project');
  assert.deepEqual(state.reads, [{ path: 'src/Case.js', whole: 1, excerpt: 0 }]);
  assert.equal(state.completed, 3);
  assert.equal(JSON.stringify(state).includes('secret.js'), false);
  const report = toolEfficiencyReport([{ projectId: 'p', toolEfficiency: state }]);
  assert.equal(report.reads[0].path, 'src/Case.js');
  assert.equal(report.largeOutputs, 3);
  const ledger = learningLedger({ tickets: [], runs: [] });
  assert.doesNotMatch(String(learningMarkup(ledger)), /Tool and context efficiency/);
});

test('regression proof tests two disposable implementations and leaves the working tree unchanged', async t => {
  const root = await scratch(t),
    dataDir = join(root, 'data'),
    project = join(root, 'project');
  await mkdir(project);
  await writeFile(join(project, 'package.json'), '{"type":"module"}');
  await writeFile(join(project, 'value.js'), 'export const value = 2;');
  await writeFile(
    join(project, 'value.test.js'),
    "import assert from 'node:assert/strict'; import {value} from './value.js'; import test from 'node:test'; test('value',()=>assert.equal(value,2));"
  );
  const runId = randomUUID(),
    artifactId = randomUUID(),
    before = bytes('export const value = 1;');
  await mkdir(join(dataDir, 'runs', runId, 'artifacts'), { recursive: true });
  await writeFile(join(dataDir, 'runs', runId, 'artifacts', artifactId + '.bin'), before);
  const baselineRun = {
    id: runId,
    regressionBaseline: { complete: true, files: [{ path: 'value.js', artifactId }] },
    artifacts: [
      { id: artifactId, path: 'value.js', kind: 'baseline', sha256: createHash('sha256').update(before).digest('hex') }
    ]
  };
  const options = {
    root: project,
    dataDir,
    baselineRun,
    config: { argv: ['node', '--test', 'value.test.js'], timeoutSeconds: 30 },
    command: plainCommandImpl,
    signal: new AbortController().signal,
    workspace: dataDir,
    onEvent() {}
  };
  assert.equal((await regressionProof(options)).status, 'proven');
  assert.equal(await readFile(join(project, 'value.js'), 'utf8'), 'export const value = 2;');
  await writeFile(join(dataDir, 'runs', runId, 'artifacts', artifactId + '.bin'), 'tampered');
  assert.equal((await regressionProof(options)).status, 'unproven');
  assert.equal(await readFile(join(project, 'value.js'), 'utf8'), 'export const value = 2;');
});

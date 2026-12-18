import test from 'node:test';
import assert from 'node:assert/strict';
import { regressionCases, inheritedCases, reviewedFix, regressionPlan } from '../lib/regression-update.mjs';
import { checkAttemptsHold, outcomeScope } from '../lib/mission-budget.mjs';
import { applyRegressionUpdate } from '../lib/regression-replay.mjs';

const seed = '1'.repeat(64),
  rotation = '2'.repeat(32),
  sha = '3'.repeat(40);
const replay = state => ({ seed, rotation, observations: [{ id: 'labels', states: Array(3).fill(state) }] });
const evidence = { gaps: ['labels'], seed, rotation };
function fixture() {
  const p = {
    id: 'p',
    integration: true,
    autonomy: 'L4',
    isolation: 'ticket',
    path: '/app',
    testProfile: { enabled: true }
  };
  const phase = { id: 'phase', name: 'Build', status: 'pending', checkFailures: 4 };
  const t = {
    id: 'target',
    workspace: 'w',
    projectId: 'p',
    revision: 1,
    phases: [phase],
    questions: [],
    condition: 'checks_failed',
    status: 'ready',
    workCopy: { status: 'active', path: '/ticket' }
  };
  const job = {
    id: 'j',
    missionId: 'm',
    status: 'paused',
    mode: 'continue',
    accessMode: 'inherit',
    waitingOn: 'owner',
    reason: checkAttemptsHold(phase),
    activeRunId: 'check'
  };
  const m = {
    runId: 'm',
    offlineRecovery: true,
    level: 'L4',
    status: 'stopped',
    scope: outcomeScope(p),
    limits: { localWorkers: true, subscriptionOnly: true, maxMinutes: 20, maxTokens: 500000 },
    ticketIds: [t.id]
  };
  const common = {
    projectId: p.id,
    phaseId: phase.id,
    revision: t.revision,
    ticketId: t.id,
    missionId: 'm',
    queueId: 'j'
  };
  const build = {
    ...common,
    id: 'original',
    type: 'execute',
    status: 'succeeded',
    allowEdits: true,
    unit: {},
    context: { project: { localWorkers: true, path: t.workCopy.path }, ticket: {} },
    sourceCheckpoint: { sha, changed: true }
  };
  const qa = {
    kind: 'independent-qa',
    passed: false,
    error: 'Independent regression checks missing or failing: labels',
    replay: replay('failed')
  };
  const check = {
    ...common,
    id: 'check',
    type: 'verification',
    status: 'failed',
    postBuild: { buildRunId: build.id, checkpoint: { runId: build.id, sha, phaseId: phase.id } },
    report: {
      managedSource: seed,
      passed: false,
      checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 3 } }, qa]
    }
  };
  const tables = { tickets: [t], runs: [build, check], queue: [job], projects: [p] };
  const store = {
    where: (table, key, value) => tables[table].filter(r => r[key] === value),
    all: table => tables[table],
    get: (table, id) => tables[table].find(r => r.id === id)
  };
  function donor(id, dependencies = []) {
    const stamp = { revision: 1, buildRunId: id + '-b', checksRunId: id + '-c', reviewRunId: id + '-r' };
    const row = {
      ...t,
      id,
      dependencies,
      verified: stamp,
      status: 'review',
      phases: [{ status: 'completed' }],
      workCopy: { status: 'active', folder: p.path }
    };
    const link = { projectId: p.id, ticketId: id, revision: 1, status: 'succeeded' };
    tables.tickets.push(row);
    tables.runs.push(
      { ...link, id: stamp.buildRunId, type: 'execute', sourceCheckpoint: { branch: 'peyton/PT-' + id, sha } },
      {
        ...link,
        id: stamp.checksRunId,
        type: 'verification',
        postBuild: { buildRunId: stamp.buildRunId },
        report: {
          passed: true,
          managedSource: seed,
          checks: [{ kind: 'independent-qa', passed: true, cases: ['labels'], replay: replay('passed') }]
        }
      },
      {
        ...link,
        id: stamp.reviewRunId,
        type: 'review',
        review: { verdict: 'approve' },
        reviewOf: { buildRunIds: [stamp.buildRunId] }
      }
    );
    return row;
  }
  const first = donor('first');
  return {
    store,
    p,
    t,
    job,
    m,
    build,
    check,
    qa,
    phase,
    first,
    donor,
    plan: (held = true) => regressionPlan(store, p, t, job, m, held),
    fix: () => reviewedFix(store, p, t, evidence)
  };
}

test('AU-109 attributes only repeated required failures on the exact starting rotation', () => {
  const { check, qa } = fixture();
  assert.deepEqual(regressionCases(check), evidence);
  assert.equal(inheritedCases(evidence, replay('failed')), true);
  assert.equal(inheritedCases(evidence, replay('passed')), false);
  assert.equal(inheritedCases(evidence, { ...replay('failed'), rotation: 'changed' }), false);
  qa.replay.observations[0].states[2] = 'missing';
  assert.equal(regressionCases(check), undefined);
  qa.replay = replay('failed');
  check.report.checks[0].passed = false;
  assert.equal(regressionCases(check), undefined);
});
test('AU-110 requires one current reviewed descendant with receipts and no circular dependency', () => {
  const { fix, first, donor, store } = fixture();
  assert.equal(fix().ticketId, 'first');
  const second = donor('second');
  assert.equal(fix(), undefined);
  second.dependencies = ['first'];
  assert.equal(fix().ticketId, 'second');
  first.dependencies = ['target'];
  assert.equal(fix(), undefined);
  first.dependencies = [];
  first.revision++;
  store.get('runs', 'second-r').review.verdict = 'changes';
  assert.equal(fix(), undefined);
});
test('AU-111 selects an exact stopped or running local step once and leaves manual holds intact', () => {
  const { plan, m, job, store, check } = fixture();
  assert.equal(plan().regressionUpdate.checkId, check.id);
  job.manualPause = true;
  assert.equal(plan(), undefined);
  job.manualPause = false;
  m.status = 'running';
  job.status = 'running';
  assert.equal(plan(false).sha, sha);
  m.offlineRecovery = false;
  assert.equal(plan(false), undefined);
  m.offlineRecovery = true;
  store.all('runs').unshift({ ticketId: 'target', regressionUpdate: { checkId: check.id } });
  assert.equal(plan(false), undefined);
});
test('AU-112 exhausted budget prevents baseline replay or working copy changes', async () => {
  const { store, m, t, phase, job, plan } = fixture();
  const update = plan().regressionUpdate;
  Object.assign(job, { status: 'running', activeRunId: 'host' });
  Object.assign(m, { status: 'running', startedAt: new Date(Date.now() - 21 * 60000).toISOString() });
  const app = { store, queue: { preferences: () => ({}) }, autopilot: { status: () => m } };
  await assert.rejects(
    applyRegressionUpdate(
      app,
      { id: 'host', missionId: m.runId, queueId: job.id },
      t,
      phase,
      update,
      new AbortController().signal
    ),
    /mission/
  );
});

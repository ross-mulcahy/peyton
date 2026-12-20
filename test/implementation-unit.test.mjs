import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { isolateCompilerCaches } from '../lib/compiler-cache.mjs';
import { nextUnit, measureUnit, unitPrompt } from '../lib/implementation-unit.mjs';
import {
  unitAllowance,
  missionTokens,
  unitAllocation,
  heldUnitRepair,
  unitBudgetHold,
  outcomeScope,
  unitRepairProgress
} from '../lib/mission-budget.mjs';
import { discoveryLimit } from '../lib/build-steps.mjs';

const project = {
  id: 'p',
  localWorkers: true,
  isolation: 'ticket',
  projectFolder: '/original',
  path: '/tree',
  testProfile: { enabled: true }
};
const ticket = {
  id: 'a',
  revision: 2,
  workCopy: { status: 'active', path: '/tree' },
  acceptance: '1) Store rows 2) Find rows 3) Replace them 4) Purge rows 5) Offline 6) Smoke'
};
const phase = { id: 'build' };
const mission = {
  runId: 'm',
  status: 'running',
  level: 'L4',
  offlineRecovery: true,
  startedAt: '2026',
  limits: { localWorkers: true, subscriptionOnly: true, maxTokens: 500000, ticketTokens: 500000 },
  ticketIds: ['a']
};
const unit = nextUnit(mission, project, ticket, phase, []);
const ref = {
  ticketId: ticket.id,
  phaseId: phase.id,
  revision: ticket.revision,
  projectId: project.id,
  context: { ticket, project },
  startedAt: '2026-01'
};
const sha = 'a'.repeat(40);
const build = {
  ...ref,
  id: 'b',
  type: 'execute',
  sourceCheckpoint: { changed: true, sha },
  unit,
  buildSteps: { checks: [{}] }
};
const report = (count = 11) => ({
  passed: true,
  checks: [{ kind: 'test', name: 'tests', passed: true, tests: { status: 'observed', count } }]
});
const check = {
  ...ref,
  id: 'c',
  type: 'verification',
  status: 'succeeded',
  postBuild: { buildRunId: 'b', checkpoint: { sha } },
  report: report(),
  unitProgress: measureUnit(build, report(), ['test_stock.py'])
};

test('a step advances only for a matching verified checkpoint and preserves prior test counts', () => {
  const next = nextUnit(mission, project, ticket, phase, [build, check]);
  assert.equal(next.id, 'AC2');
  assert.deepEqual(next.passed, ['AC1']);
  assert.equal(next.sha, sha);
  assert.deepEqual(next.counts, [{ name: 'tests', count: 11 }]);
  assert.match(unitPrompt({ map: [], commands: 4 }, next, ticket, project.testProfile), /2\) Find rows/);
  assert.equal(
    nextUnit(mission, project, ticket, phase, [build, { ...check, status: 'failed', report: { passed: false } }]).id,
    'AC1'
  );
  for (const bad of [
    { unitProgress: null },
    { unitProgress: { ...check.unitProgress, sha: 'b'.repeat(40) } },
    { unitProgress: { ...check.unitProgress, passed: ['AC2'] } },
    { postBuild: { ...check.postBuild, checkpoint: { sha: 'bad' } } }
  ]) {
    assert.throws(() => nextUnit(mission, project, ticket, phase, [build, { ...check, ...bad }]));
  }
  assert.throws(() => nextUnit(mission, project, { ...ticket, requirements: 'revised' }, phase, [build, check]));
  for (const patch of [{ offlineRecovery: false }, { level: 'L3' }, { status: 'stopped' }, { ticketIds: ['a', 'b'] }]) {
    assert.equal(nextUnit({ ...mission, ...patch }, project, ticket, phase, []), undefined);
  }
});

test('missing executable tests, falling counts, repeated checks and unmapped changes cannot earn a new step', () => {
  const prior = { ...build, unit: { ...unit, counts: [{ name: 'tests', count: 10 }] } };
  for (const [count, files] of [
    [9, ['test_stock.py']],
    [10, ['test_stock.py']],
    [11, ['stock.py']],
    [null, ['test_stock.py']]
  ]) {
    const proof = report(count);
    assert.equal(measureUnit(prior, proof, files), undefined);
    assert.equal(proof.passed, false);
  }
  assert.equal(measureUnit(prior, report(), ['test_stock.py']).final, false);
  const last = {
    ...build,
    unit: { ...unit, index: 5, passed: ['AC1', 'AC2', 'AC3', 'AC4', 'AC5'] },
    buildSteps: { checks: Array.from({ length: 6 }, () => ({})) }
  };
  assert.ok(measureUnit(last, report(), ['test_stock.py']).final);
});

test('progress releases the next allowance without replenishing the mission, review or failed step balances', () => {
  const spent = { ...build, usage: { inputTokens: 123000, cachedInputTokens: 112000, outputTokens: 7000 } };
  const next = nextUnit(mission, project, ticket, phase, [spent, check]);
  assert.equal(unitAllowance(mission, [], ticket.id, unit, 400000), 160000);
  assert.equal(unitAllowance(mission, [spent], ticket.id, unit, 270000), 0);
  assert.equal(unitAllowance(mission, [spent], ticket.id, next, 270000), 78000);
  assert.equal(missionTokens(mission, [spent]), 130000);
  assert.equal(unitAllowance(mission, [spent], ticket.id, next, 50000), 50000);
  assert.equal(
    discoveryLimit(
      { commands: 4, overlap: 120 },
      { reads: [{ whole: 0, excerpt: 3, overlap: 150 }], completed: 3, outputBytes: 20000 },
      true
    ),
    'Repeated source reads'
  );
});

test('cloning leaves module caches behind without affecting dependencies, source trees or other build outputs', async t => {
  const { dir } = await temporaryWorkspace(t, 'peyton-clean-');
  const folder = join(dir, 'base'),
    dataDir = join(dir, 'state');
  await mkdir(join(folder, 'build/module-cache'), { recursive: true });
  await writeFile(join(folder, 'build/module-cache/old.pcm'), 'location dependent');
  await writeFile(join(folder, 'build/build-number'), '42');
  await writeFile(join(folder, 'source.swift'), 'let x = 1');
  const copy = await createWorkspace({ folder, dataDir, projectId: 'p', ticketId: 'a' });
  assert.deepEqual(await readdir(join(copy.path, 'build')), ['build-number']);
  assert.equal(await readFile(join(folder, 'build/module-cache/old.pcm'), 'utf8'), 'location dependent');
  await mkdir(join(copy.path, 'build/module-cache'));
  await writeFile(join(copy.path, 'build/module-cache/previous.pcm'), 'older');
  const archive = join(dataDir, 'saved');
  assert.deepEqual(await isolateCompilerCaches(copy.path, archive), ['build/module-cache']);
  assert.equal(
    await readFile(join(archive, (await readdir(archive))[0], 'build-module-cache/previous.pcm'), 'utf8'),
    'older'
  );
  assert.equal(await readFile(join(copy.path, 'build/build-number'), 'utf8'), '42');
  await symlink(folder, join(copy.path, 'build/module-cache'), 'dir');
  await assert.rejects(isolateCompilerCaches(copy.path, archive), /Unsafe/);
  assert.equal(await readFile(join(folder, 'source.swift'), 'utf8'), 'let x = 1');
});

import { preflightRetry } from '../lib/mission-readiness.mjs';
test('only an unused preflight refusal can rebind an obsolete investigation to the exact newer draft', () => {
  const item = { ...ticket, projectId: project.id };
  const job = { id: 'queue', activeRunId: 'refused' };
  const previous = { ...mission, status: 'stopped', investigation: { runId: 'old', sha: 'old' } };
  const refused = {
    ...ref,
    id: job.activeRunId,
    queueId: job.id,
    missionId: mission.runId,
    type: 'execute',
    status: 'failed',
    unit: { sha, parentId: build.id },
    error: 'The working copy changed after investigation. Inspect the new checkpoint before retrying.'
  };
  const retry = (change = {}, state = previous, proof = check) =>
    preflightRetry([build, proof, { ...refused, ...change }], job, item, phase, state);
  assert.deepEqual(retry(), { runId: refused.id, sha, phaseId: phase.id, preflight: true });
  for (const change of [
    { usage: { inputTokens: 1 } },
    { sourceCheckpoint: { sha } },
    { providerSession: 'started' },
    { revision: 1 },
    { error: 'different error' },
    { unit: { sha: 'another', parentId: build.id } }
  ])
    assert.equal(retry(change), undefined);
  assert.equal(retry({}, { ...previous, investigation: { sha } }), undefined);
  assert.equal(retry({}, previous, { ...check, postBuild: null }), undefined);
  const scoped = {
    ...refused,
    id: 'diagnostic',
    efficiency: { skills: [{ id: 'peyton-diagnose' }] },
    error: 'The local step could not be scoped to this checkpoint.'
  };
  const chained = first =>
    preflightRetry([build, check, first, scoped], { ...job, activeRunId: scoped.id }, item, phase, {
      ...previous,
      investigation: retry()
    });
  assert.equal(chained(refused).sha, sha);
  assert.equal(chained({ ...refused, usage: { outputTokens: 20 } }), undefined);
  assert.equal(chained({ ...refused, unit: { ...refused.unit, sha: 'stale' } }), undefined);
});

function failedAttempt() {
  const ids = { queueId: 'q', missionId: mission.runId };
  const worker = {
    ...structuredClone(build),
    ...ids,
    status: 'succeeded',
    allowEdits: true,
    usage: { inputTokens: 127000, cachedInputTokens: 100000, outputTokens: 319 }
  };
  const failure = { kind: 'test', repairable: true, tests: ['test_total'], failures: 1, errors: 0 };
  const verification = {
    ...check,
    ...ids,
    status: 'failed',
    unitProgress: null,
    postBuild: { buildRunId: build.id, checkpoint: { runId: build.id, sha, phaseId: phase.id } },
    report: { passed: false, checks: [{ ...report(72).checks[0], passed: false, exitCode: 1, failure }] }
  };
  return [worker, verification];
}
test('adaptive corrections can borrow only from future implementation work and cannot spend review capacity', () => {
  const history = failedAttempt();
  const next = nextUnit(mission, project, ticket, phase, history);
  const allocate = (available, options = mission) => unitAllocation(options, history, ticket.id, next, available);
  const budget = allocate(272681);
  assert.equal(budget.stepSpent, 127319);
  assert.equal(budget.original, 32681);
  assert.equal(budget.reviewReserve, 100000);
  assert.equal(budget.allowance, 96000);
  assert.equal(budget.borrowed, 63319);
  assert.equal(allocate(32000).allowance, 32000);
  assert.equal(allocate(31999).allowance, 0);
  assert.equal(allocate(400000, { ...mission, startedAt: '2027' }).borrowed, 0);
  assert.equal(allocate(272681, { ...mission, offlineRecovery: false }).allowance, 0);
  assert.equal(allocate(272681, { ...mission, ticketIds: ['a', 'b'] }).allowance, 0);
  history[0].usage.inputTokens = 367681;
  assert.equal(unitAllowance(mission, history, ticket.id, { ...next, total: 1 }, 100000), 32000);
  history[0].usage.inputTokens++;
  assert.equal(unitAllowance(mission, history, ticket.id, { ...next, total: 1 }, 100000), 0);
});
test('adaptive resume needs a matching failed host check, unchanged scope and a budget hold', () => {
  const history = failedAttempt(),
    next = nextUnit(mission, project, ticket, phase, history);
  const prior = { ...mission, scope: outcomeScope(project), status: 'stopped' };
  const held = { ...ticket, condition: 'checks_failed', status: 'ready' };
  const job = { id: 'q', missionId: 'm', reason: unitBudgetHold };
  const resume = (extra = {}, item = held, settings = project) =>
    heldUnitRepair(history, { ...job, ...extra }, item, phase, settings, prior);
  assert.equal(resume().runId, check.id);
  assert.equal(resume({ manualPause: true }), undefined);
  assert.equal(resume({ reason: 'user stopped' }), undefined);
  assert.equal(resume({}, { ...held, acceptance: 'changed' }), undefined);
  assert.equal(resume({}, held, { ...project, path: '/elsewhere' }), undefined);
  for (const change of [
    ([, r]) => (r.postBuild.checkpoint.sha = 'b'.repeat(40)),
    ([, r]) => (r.queueId = 'x'),
    ([, r]) => (r.report.checks[0].failure.repairable = false),
    ([, r]) => (r.report.checks[0].tests.count = 0),
    ([r]) => (r.sourceCheckpoint.changed = false),
    ([r]) => (r.testIntegrity = { passed: false })
  ]) {
    history.splice(0, 2, ...failedAttempt());
    change(history);
    assert.equal(resume(), undefined);
    assert.equal(unitAllowance(mission, history, ticket.id, next, 272681), 0);
  }
});
test('adaptive retries need fewer failures or compilation progress and preserve observed tests', () => {
  const history = failedAttempt(),
    [worker, failed] = history;
  const next = nextUnit(mission, project, ticket, phase, history);
  const allocate = () => unitAllocation(mission, history, ticket.id, next, 272681);
  worker.unitBudget = allocate();
  assert.equal(allocate().allowance, 0);
  assert.ok(allocate().stalled);
  assert.equal(unitRepairProgress(history, failed, mission), false);
  worker.unitBudget.failure.count = 2;
  assert.equal(allocate().allowance, 200000 - 127319);
  assert.ok(unitRepairProgress(history, failed, mission));
  assert.equal(unitRepairProgress(history, failed, { ...mission, status: 'stopped' }), false);
  assert.equal(measureUnit(worker, report(71), ['test_stock.py']), undefined);
  assert.ok(measureUnit(worker, report(72), ['test_stock.py']));
  failed.report.checks[0].tests.count = 71;
  assert.equal(allocate().allowance, 0);
  worker.unitBudget.failure = { kind: 'build', name: 'Compile', count: 1, observed: 0 };
  assert.equal(allocate().allowance, 0);
  failed.report.checks.unshift({ kind: 'build', name: 'Compile', passed: true });
  assert.equal(allocate().allowance, 200000 - 127319);
});
test('adaptive sharing releases a later step only for a verified advance', () => {
  const [worker] = failedAttempt();
  worker.usage.inputTokens = 199681;
  const history = [worker, check];
  const next = nextUnit(mission, project, ticket, phase, history);
  assert.equal(unitAllowance(mission, history, ticket.id, next, 200000), 48000);
  assert.equal(unitAllowance(mission, [worker], ticket.id, next, 200000), 0);
});

test('distinct defects can replace each other once with a complete suite, preserving diagnosis across guidance', () => {
  const [worker, failed] = failedAttempt();
  const history = [worker, failed],
    next = nextUnit(mission, project, ticket, phase, history);
  const first = unitAllocation(mission, history, ticket.id, next, 272681);
  const second = structuredClone(worker),
    receipt = structuredClone(failed);
  second.id = 'b2';
  second.unit = next;
  second.sourceCheckpoint.sha = 'b'.repeat(40);
  second.usage = { inputTokens: 41000, outputTokens: 1000 };
  second.unitBudget = first;
  receipt.id = 'c2';
  receipt.postBuild = {
    buildRunId: second.id,
    checkpoint: { runId: second.id, sha: second.sourceCheckpoint.sha, phaseId: phase.id }
  };
  const problem = receipt.report.checks[0].failure;
  Object.assign(problem, {
    total: 72,
    tests: ['test_label'],
    locations: ['test_display.py:4'],
    errors: 1,
    failures: 0,
    exception: 'TypeError'
  });
  history.push(second, receipt);
  const current = nextUnit(mission, project, ticket, phase, history);
  const allocate = () => unitAllocation(mission, history, ticket.id, current, 230681);
  const retry = allocate();
  assert.deepEqual(retry.failure.cleared, ['test_total']);
  assert.equal(retry.failure.target, 'test-contract');
  assert.equal(retry.attempt, 2);
  assert.equal(retry.correctionSpent, 42000);
  assert.equal(retry.correctionCap, 200000);
  assert.ok(unitRepairProgress(history, receipt, mission));
  const legacy = structuredClone(first.failure);
  delete legacy.tests;
  second.unitBudget.failure = legacy;
  assert.equal(allocate().failure.replacement, true);
  history.push({
    ...ref,
    id: 'g',
    type: 'guidance',
    status: 'succeeded',
    allowEdits: false,
    fileAccess: { mode: 'read-only' },
    usage: { inputTokens: 20000, outputTokens: 2000 }
  });
  assert.equal(allocate().remaining, 308681);
  const paused = { ...phase, name: 'Build', checkFailures: 3 };
  const job = {
    id: 'q',
    missionId: 'm',
    waitingOn: 'owner',
    activeRunId: receipt.id,
    reason: "Peyton's checks failed 3 times after Build. Inspect the saved check output before resuming."
  };
  const prior = { ...mission, scope: outcomeScope(project), status: 'stopped' };
  const resume = patch =>
    heldUnitRepair(
      history,
      { ...job, ...patch },
      { ...ticket, condition: 'checks_failed', status: 'ready' },
      paused,
      project,
      prior
    );
  assert.equal(resume({}).verificationId, receipt.id);
  assert.equal(resume({ activeRunId: 'other' }), undefined);
  assert.equal(resume({ manualPause: true }), undefined);
  history.at(-1).allowEdits = true;
  assert.equal(resume({}), undefined);
  history.pop();
  for (const patch of [
    { total: 71 },
    { tests: ['test_total'] },
    { tests: [] },
    { tests: ['test_other', 'test_label'] }
  ]) {
    const saved = { ...problem };
    Object.assign(problem, patch);
    assert.equal(allocate().allowance, 0);
    Object.assign(problem, saved);
  }
  second.unitBudget.failure = { ...legacy, tests: ['test_total'], cleared: ['test_label'] };
  assert.equal(allocate().allowance, 0);
});
test('a cumulative correction balance limits every attempt and never replenishes on a new failure', () => {
  const [worker, failed] = failedAttempt();
  const current = nextUnit(mission, project, ticket, phase, [worker, failed]);
  const earlier = {
    ...worker,
    id: 'earlier',
    unitBudget: { failure: {} },
    usage: { inputTokens: 160000, outputTokens: 0 }
  };
  const history = [earlier, worker, failed];
  const allocate = () => unitAllocation(mission, history, ticket.id, { ...current, total: 1 }, 400000);
  assert.equal(allocate().allowance, 40000);
  earlier.usage.inputTokens = 169000;
  assert.equal(allocate().allowance, 0);
  earlier.usage.inputTokens = 100;
  history.unshift({ ...earlier, id: 'prior1' }, { ...earlier, id: 'prior2' });
  assert.equal(allocate().allowance, 0);
});

test('automatic guidance respects expiry, manual stop, replacement and the review reserve', async () => {
  const { guidanceBudget } = await import('../lib/mission-budget.mjs');
  const start = Date.now(),
    state = {
      ...mission,
      limits: { ...mission.limits, maxMinutes: 20 },
      status: 'stopped',
      startedAt: new Date(start).toISOString()
    };
  const reserve = (patch = {}, used = 0, elapsed = 0) =>
    guidanceBudget(
      { ...state, ...patch },
      [{ ticketId: ticket.id, startedAt: state.startedAt, usage: { inputTokens: used, outputTokens: 0 } }],
      ticket.id,
      'm',
      start + elapsed
    );
  assert.equal(reserve({}, 370000).allowance, 30000);
  assert.equal(reserve({}, 200000, 1199000).ms, 1000);
  assert.throws(() => reserve({}, 390000));
  assert.throws(() => reserve({ ownerStopped: true }));
  assert.throws(() => reserve({ runId: 'different' }));
  assert.throws(() => reserve({}, 0, 1200000));
});
test('a test correction must preserve the identity and assertions of the earlier regression', async () => {
  const { preservesRegression } = await import('../lib/checkpoint-review.mjs');
  const before = 'def test_total(): self.assertEqual(value["total"], 7)';
  const proof = { tests: ['test_total'] };
  assert.ok(preservesRegression(before, 'def test_total(): self.assertEqual(value, 7)', proof));
  assert.equal(preservesRegression(before, 'def test_total(): pass', proof), false);
  assert.equal(preservesRegression(before, 'def test_other(): self.assertEqual(value, 7)', proof), false);
});

test('AU-128 a new checked review can fund a distinct repair, never the same review twice', () => {
  const target = { sha, reviewId: 'r' };
  const upcoming = {
    ...unit,
    repair: true,
    index: 5,
    passed: ['AC1', 'AC2', 'AC3', 'AC4', 'AC5', 'AC6'],
    parentId: 'b',
    sha,
    reviewTargets: target
  };
  const previous = {
    ...build,
    unit: { ...upcoming, reviewTargets: { sha: 'old', reviewId: 'first' } },
    usage: { inputTokens: 175000, outputTokens: 5000 }
  };
  const review = {
    ...ref,
    id: 'r',
    type: 'review',
    status: 'succeeded',
    allowEdits: false,
    review: { verdict: 'changes_requested' },
    reviewOf: { checkpoint: { sha, runId: 'b' } }
  };
  const allocate = () => unitAllocation(mission, [previous, review], 'a', upcoming, 400000);
  assert.ok(allocate().allowance >= 48000);
  assert.ok(allocate().allowance <= allocate().remaining - allocate().reviewReserve);
  previous.unit.reviewTargets.reviewId = 'r';
  assert.equal(allocate().allowance, 0);
});

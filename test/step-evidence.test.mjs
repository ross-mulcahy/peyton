import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, symlink, realpath, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stepEvidence, inspectSmokeOutput, evidenceResume } from '../lib/step-evidence.mjs';
import { measureUnit, nextUnit } from '../lib/implementation-unit.mjs';
import { fitUnit, patchCapacity } from '../lib/unit-capacity.mjs';
import { shouldYield } from '../lib/session-usage.mjs';
import { unitAllocation, turnAllowance } from '../lib/mission-budget.mjs';

const phase = { id: 'p' };
const mission = {
  runId: 'mission',
  level: 'L4',
  offlineRecovery: true,
  ticketIds: ['t'],
  status: 'running',
  startedAt: '2026-03-01T10:00:00Z',
  limits: { maxMinutes: 20, localWorkers: true, subscriptionOnly: true, maxTokens: 500000, ticketTokens: 500000 }
};
const clock = Date.parse(mission.startedAt) + 30000;
function fixture() {
  const profile = { enabled: true, acceptanceChecks: [{ criterion: 'Restore settings', checks: ['Restore'] }] };
  const project = {
    id: 'proj',
    testProfile: profile,
    path: '/copy',
    projectFolder: '/base',
    isolation: 'ticket',
    localWorkers: true
  };
  const ticket = {
    id: 't',
    projectId: project.id,
    revision: 1,
    workCopy: { status: 'active', path: project.path },
    acceptance:
      'Save settings\nRestore settings\nNative smoke: Preview works and leaves no database file.\nCheck ordering'
  };
  const shared = {
    ticketId: ticket.id,
    revision: 1,
    projectId: project.id,
    phaseId: phase.id,
    context: { project, ticket },
    missionId: mission.runId
  };
  const unit = nextUnit(mission, project, ticket, phase, []);
  const sha = 'a'.repeat(40);
  const build = {
    ...shared,
    type: 'execute',
    id: 'build',
    unit,
    sourceCheckpoint: { sha, changed: true },
    buildSteps: { checks: [{}, {}, {}, {}] }
  };
  const native = {
    kind: 'native-smoke',
    passed: true,
    nativeBuild: '8',
    details: [{ name: 'Preview opens', passed: true }],
    outputObservation: { cacheOrDatabaseFiles: false }
  };
  const report = {
    managedSource: 'b'.repeat(64),
    passed: true,
    checks: [{ kind: 'test', name: 'Restore', passed: true, tests: { status: 'observed', count: 3 } }, native]
  };
  const check = {
    ...shared,
    type: 'verification',
    id: 'verify',
    status: 'succeeded',
    report,
    postBuild: { buildRunId: build.id, checkpoint: { sha } }
  };
  return { profile, project, ticket, build, check, report, native, unit };
}
test('AU-113 checks all linked local evidence on one candidate and stops at the first gap', () => {
  const { project, ticket, build, check, report, native } = fixture();
  check.unitProgress = measureUnit(build, report, ['test_state.py']);
  assert.deepEqual(check.unitProgress.passed, ['AC1', 'AC2', 'AC3']);
  assert.deepEqual(
    check.unitProgress.evidence.map(c => c.method),
    ['mapped-test', 'native-output']
  );
  const next = nextUnit(mission, project, ticket, phase, [build, check]);
  assert.equal(next.id, 'AC4');
  native.outputObservation.cacheOrDatabaseFiles = true;
  assert.throws(() => nextUnit(mission, project, ticket, phase, [build, check]), /group/);
  report.checks[0].tests.count++;
  assert.equal(measureUnit({ ...build, unit: next }, report, ['test_state.py']), undefined);
  assert.equal(report.passed, false);
});
test('AU-113 missing, stale or unsuccessful observations cannot release an implementation worker', () => {
  const { build, check, report, unit } = fixture();
  const worker = {
    ...build,
    sourceCheckpoint: { ...build.sourceCheckpoint, changed: false },
    unit: { ...unit, index: 1, sha: build.sourceCheckpoint.sha, parentId: build.id }
  };
  check.unitProgress = { sha: build.sourceCheckpoint.sha, passed: ['AC1'] };
  const resume = () => evidenceResume([build, check, worker], worker);
  assert.equal(resume().matched.length, 2);
  check.postBuild.checkpoint.sha = '0'.repeat(40);
  assert.equal(resume(), undefined);
  report.checks[0].tests.count = 0;
  assert.deepEqual(stepEvidence(build, report, 1), []);
  report.checks[0].tests.count = 2;
  report.checks.push({ kind: 'build', passed: false });
  assert.deepEqual(stepEvidence(build, report, 1), []);
});
test('AU-116 observes only bounded regular sandbox output at native smoke exit', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'step-proof-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'home'));
  assert.deepEqual(await inspectSmokeOutput(root), { cacheOrDatabaseFiles: false });
  await writeFile(join(root, 'home', 'preview.sqlite3'), 'fixture');
  assert.deepEqual(await inspectSmokeOutput(root), { cacheOrDatabaseFiles: true });
  await symlink(root, join(root, 'home', 'other'));
  assert.equal(await inspectSmokeOutput(root), undefined);
});
test('AU-114 measured context fits another turn while keeping the original review reserve', () => {
  const { build } = fixture();
  const earlier = { ticketId: 't', startedAt: mission.startedAt, usage: { inputTokens: 276317, outputTokens: 0 } };
  const run = { ...build, unit: { ...build.unit, total: 6, index: 3, passed: ['AC1', 'AC2', 'AC3'] } };
  const budget = { remaining: 223683, reviewReserve: 100000, stepSpent: 0, allowance: 48000, borrowed: 20317 };
  run.unitBudget = budget;
  const fitted = fitUnit(run, mission, [earlier], 47830, clock);
  assert.equal(shouldYield(27902, 0, budget.allowance), true);
  assert.equal(shouldYield(27902, 0, fitted.allowance), false);
  assert.ok(fitted.ceiling <= budget.remaining - budget.reviewReserve);
  assert.equal(fitUnit(run, mission, [earlier], 47830, clock + 1200000), undefined);
  run.unitBudget.failure = {};
  assert.equal(fitUnit(run, mission, [earlier], 47830, clock), undefined);
});
test('AU-115 patch-only recovery includes reported cached usage and cannot replenish a step', () => {
  const { build } = fixture();
  const unit = { ...build.unit, sha: 'a'.repeat(40) };
  const budget = unitAllocation(mission, [], 't', unit, turnAllowance(mission, [], 't', true));
  const run = { ...build, unit, unitBudget: budget, tokenAllowance: budget.allowance };
  run.unitBudget = fitUnit(run, mission, [], 47000, clock);
  const used = { inputTokens: 138000, cachedInputTokens: 110000, outputTokens: 3000 };
  const left = patchCapacity(run, used);
  assert.equal(left, 59000);
  assert.equal(patchCapacity(run, { ...used, inputTokens: 153000 }), 0);
  assert.equal(patchCapacity(run, null), 0);
  assert.equal(patchCapacity({ ...run, unit: { ...unit, repair: true } }, used), 0);
});

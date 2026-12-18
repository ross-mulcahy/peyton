import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { repository, collectSource } from '../lib/source-repository.mjs';
import { assertionSite } from '../lib/assertion-recovery.mjs';
import { defectEvidence } from '../lib/unit-defects.mjs';
import { replayAssertion } from '../lib/diagnostic-replay.mjs';
import { applicationFlow, checkApplicationFlow } from '../lib/application-flow.mjs';
import { unitAllocation, heldUnitRepair, correctionHold, outcomeScope } from '../lib/mission-budget.mjs';

const name = 'test_board';
function failed(line, expr) {
  return {
    kind: 'test',
    name: 'Suite',
    passed: false,
    exitCode: 1,
    tests: { status: 'observed', count: 9 },
    failure: {
      repairable: true,
      kind: 'test',
      cause: 'assertion failed',
      tests: [name],
      locations: ['test_board.py:' + line],
      failures: 1,
      errors: 0,
      total: 9
    },
    logTail:
      '  File "/tmp/test_board.py", line ' +
      line +
      ', in test_board\n    ' +
      expr +
      '\nAssertionError: private contents'
  };
}
function fixture() {
  const common = {
    projectId: 'p',
    ticketId: 't',
    revision: 1,
    phaseId: 'phase',
    missionId: 'm',
    queueId: 'q',
    context: {
      project: {
        localWorkers: true,
        path: '/copy',
        testProfile: { commands: [{ name: 'Suite', kind: 'test', argv: ['/usr/bin/python3', '-m', 'unittest'] }] }
      },
      ticket: {}
    }
  };
  const build = {
    ...common,
    id: 'b',
    type: 'execute',
    status: 'succeeded',
    allowEdits: true,
    sourceCheckpoint: { sha: 'a'.repeat(40), changed: true },
    unit: { key: 'k', id: 'AC3', index: 2, total: 3, passed: ['AC1', 'AC2'] }
  };
  function verification(id, parent, issue) {
    return {
      ...common,
      id,
      type: 'verification',
      status: 'failed',
      postBuild: {
        buildRunId: parent.id,
        checkpoint: { runId: parent.id, phaseId: 'phase', sha: parent.sourceCheckpoint.sha }
      },
      report: { passed: false, checks: [issue] }
    };
  }
  const first = failed(7, 'self.assertTrue(saved)');
  const proof = verification('c', build, first);
  const prior = defectEvidence([], build, proof, first, 1);
  const fix = {
    ...build,
    id: 'd',
    sourceCheckpoint: { sha: 'b'.repeat(40), changed: true },
    unit: { ...build.unit, parentId: 'b', sha: build.sourceCheckpoint.sha },
    unitBudget: { checkId: proof.id, failure: prior }
  };
  const last = verification('e', fix, failed(9, 'self.assertEqual(row, expected)'));
  const history = [build, proof, fix, last];
  const project = { id: 'p' },
    mission = {
      runId: 'm',
      scope: outcomeScope(project),
      level: 'L4',
      offlineRecovery: true,
      status: 'stopped',
      ticketIds: ['t'],
      limits: { subscriptionOnly: true, localWorkers: true, maxTokens: 500000, ticketTokens: 500000 }
    };
  const job = { id: 'q', missionId: 'm', waitingOn: 'failure', reason: correctionHold };
  const plan = () =>
    heldUnitRepair(
      history,
      job,
      { id: 't', revision: 1, condition: 'checks_failed', status: 'ready', workCopy: { path: '/copy' } },
      { id: 'phase' },
      project,
      mission
    );
  const allocate = (available = 400000) =>
    unitAllocation(
      { ...mission, status: 'running' },
      history,
      't',
      { ...fix.unit, parentId: fix.id, sha: fix.sourceCheckpoint.sha },
      available
    );
  return { build, proof, fix, last, history, job, plan, allocate };
}
test('AU-117 later distinct assertion can reopen the exact historical hold without promoting the test', () => {
  const { job, plan, allocate, fix, proof, last } = fixture();
  assert.equal(plan().verificationId, last.id);
  const budget = allocate();
  assert.equal(budget.failure.assertion.mode, 'advance');
  assert.equal(budget.allowance, 144000);
  assert.ok(!JSON.stringify(budget).includes('private contents'));
  job.manualPause = true;
  assert.equal(plan(), undefined);
  job.manualPause = false;
  job.reason = 'user stop';
  assert.equal(plan(), undefined);
  job.reason = correctionHold;
  proof.postBuild.checkpoint.sha = 'stale';
  assert.equal(plan(), undefined);
  proof.postBuild.checkpoint.sha = fix.unit.sha;
  last.report.checks[0].failure.total = 8;
  assert.equal(plan(), undefined);
});
test('AU-117 rejects renumbering, moving backwards, recurrent assertions and unlinked runs', () => {
  const { last, fix, plan } = fixture();
  last.report.checks[0] = failed(12, 'self.assertTrue(saved)');
  assert.equal(plan(), undefined);
  last.report.checks[0] = failed(6, 'self.assertTrue(other)');
  assert.equal(plan(), undefined);
  last.report.checks[0] = failed(8, 'self.assertTrue(other)');
  fix.unitBudget.failure.assertion = { visited: [assertionSite(last.report.checks[0], name).digest] };
  assert.equal(plan(), undefined);
  delete fix.unitBudget.failure.assertion;
  fix.unit.parentId = 'another';
  assert.equal(plan(), undefined);
});
test('AU-120 an unchanged site gets one bounded strategy change following a confirmed diagnostic replay', () => {
  const { last, proof, fix, allocate } = fixture();
  last.report.checks[0] = proof.report.checks[0];
  assert.equal(allocate().allowance, 0);
  fix.diagnosis = { reproduced: true, sha: fix.unit.sha, line: 7 };
  assert.equal(allocate(47000).allowance, 0);
  fix.diagnosis.sha = 'wrong';
  assert.equal(allocate().allowance, 0);
  fix.diagnosis.sha = fix.unit.sha;
  const result = allocate();
  assert.equal(result.failure.assertion.mode, 'alternative');
  assert.equal(result.allowance, 96000);
  fix.unitBudget.failure.assertion = result.failure.assertion;
  assert.equal(allocate().allowance, 0);
});
test('AU-119 startup evidence must cite a real production caller on the checked source', () => {
  const ticket = { requirements: 'On launch restore the saved board, then refresh.' };
  const project = { localWorkers: true, testProfile: { sources: ['App.swift', 'test_board.py', 'store.py'] } };
  const files = new Map([
    ['App.swift', { bytes: Buffer.from('func start() { loadBoard() }') }],
    ['test_board.py', { bytes: Buffer.from('def main(): pass') }],
    ['store.py', { bytes: Buffer.from('def read(): pass') }]
  ]);
  const flow = applicationFlow(ticket, project, ['AC1'], { files, hash: 'tree' });
  const check = (evidence, status = 'met') =>
    checkApplicationFlow({ verdict: 'approve', criteria: [{ id: 'FLOW1', status, evidence }] }, flow).verdict;
  assert.equal(check('App.swift:1 restores before refreshing.'), 'approve');
  for (const cite of ['App.swift:2', 'test_board.py:1', 'store.py:1', 'no proof'])
    assert.equal(check(cite), 'changes_requested');
  assert.equal(check('App.swift:1', 'unclear'), 'changes_requested');
  assert.equal(applicationFlow({ requirements: 'Export results' }, project, ['AC1'], { files }), undefined);
});
test(
  'AU-118 isolated replay compares read and write keys, keeps private values out of the receipt and leaves source intact',
  { skip: process.platform !== 'darwin' },
  async t => {
    const { dir } = await temporaryWorkspace(t, 'peyton-assertion-');
    const root = join(dir, 'root'),
      dataDir = join(dir, 'data');
    await mkdir(root);
    await mkdir(dataDir);
    await writeFile(
      join(root, 'board.py'),
      'class Board:\n    def store(self,key):self.key=key\n    def read(self,key):return self.key==key\n'
    );
    const script =
      "import unittest\nfrom board import Board\nclass Test(unittest.TestCase):\n    def test_board(self):\n        rows=Board()\n        rows.store('blue/tasks')\n        self.assertTrue(rows)\n        row=rows.read('tasks')\n        self.assertTrue(row)\n        self.assertEqual(0,1)\n";
    await writeFile(join(root, 'test_board.py'), script);
    const snapshot = await collectSource(root, dataDir),
      repo = await repository(dataDir, 'p'),
      sha = await repo.commit('workspace', snapshot, 'Synthetic');
    const from = assertionSite(failed(7, 'self.assertTrue(rows)'), name),
      site = assertionSite(failed(9, 'self.assertTrue(row)'), name);
    const run = {
      projectId: 'p',
      unit: { sha },
      unitBudget: { failure: { name: 'Suite', tests: [name], site, assertion: { mode: 'advance', from } } },
      context: {
        project: {
          testProfile: {
            commands: [{ name: 'Suite', kind: 'test', argv: ['/usr/bin/python3', '-B', '-m', 'unittest', '-v'] }]
          }
        }
      }
    };
    const replay = () => replayAssertion({ dataDir }, run, snapshot, new AbortController().signal);
    const result = await replay();
    assert.equal(result.previousReached, 7);
    assert.equal(result.comparisonLine, 10);
    assert.equal(result.experiment, 'match-write-key');
    assert.ok(!JSON.stringify(result).includes('blue'));
    assert.equal(await readFile(join(root, 'test_board.py'), 'utf8'), script);
    from.digest = 'removed';
    await assert.rejects(replay(), /reproduced/);
  }
);

test('AU-123/124 link read-only guidance around a grouped failure and lend only unused implementation funds', () => {
  const { fix, history, last, allocate } = fixture();
  const detail = last.report.checks[0].failure;
  detail.failures = 3;
  detail.locations.push('test_board.py:10');
  assert.equal(allocate().allowance, 0);
  fix.diagnosis = {
    reproduced: true,
    sha: fix.unit.sha,
    line: 7,
    experiment: 'repeat',
    comparison: 'same-assertion',
    comparisonLine: 7
  };
  const guide = {
    ...last,
    type: 'guidance',
    allowEdits: false,
    fileAccess: { mode: 'read-only' },
    status: 'succeeded'
  };
  history.splice(3, 0, { ...guide, id: 'g1' });
  history.push({ ...guide, id: 'g2' });
  const b = allocate();
  assert.equal(b.failure.count, 1);
  assert.equal(b.failure.production.assertions, 3);
  assert.equal(b.allowance, 240000);
  assert.equal(b.reviewReserve, 100000);
  assert.equal(allocate(47000).allowance, 0);
  history[2].startedAt = '2026-01-02';
  history[2].usage = { inputTokens: 175000, outputTokens: 1000 };
  history[3].startedAt = '2026-01-03';
  history[3].usage = { inputTokens: 23000, outputTokens: 1000 };
  const { unit } = fix;
  const mission = {
    startedAt: '2026-01-01',
    level: 'L4',
    status: 'running',
    offlineRecovery: true,
    ticketIds: ['t'],
    limits: { subscriptionOnly: true, localWorkers: true, maxTokens: 500000, ticketTokens: 500000 }
  };
  const allocation = unitAllocation(
    mission,
    history,
    't',
    { ...unit, parentId: fix.id, sha: fix.sourceCheckpoint.sha },
    400000
  );
  assert.equal(allocation.allowance, 200000);
  assert.equal(allocation.correctionSpent, 176000);
  assert.equal(allocation.remaining, 300000);
  history[3].allowEdits = true;
  assert.equal(allocate().failure, undefined);
  history[3].allowEdits = false;
  detail.tests.push('test_another');
  assert.equal(allocate().allowance, 0);
  detail.tests.pop();
  fix.diagnosis.sha = 'wrong';
  assert.equal(allocate().allowance, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { reconsiderGoal, goalTestEvidence } from '../lib/goal-reconsider.mjs';

test('review reconsideration binds the rejected receipt, edit, mission, tree and passing checks', () => {
  const base = { projectId: 'p', ticketId: 't', missionId: 'm', phaseId: 'phase', revision: 3 };
  const ticket = { id: 't', projectId: 'p', goalRunId: 'scope', revision: 3 };
  const phase = { id: 'phase', reviewFailures: 1 };
  const edit = {
    ...base,
    id: 'edit',
    type: 'execute',
    status: 'succeeded',
    claimCheck: { passed: true },
    goalChange: { paths: ['a'], after: 'tree' }
  };
  const checks = {
    ...base,
    id: 'check',
    type: 'verification',
    status: 'succeeded',
    postBuild: { buildRunId: 'edit' },
    report: { tree: 'tree', passed: true },
    result: { summary: 'Host observations' }
  };
  const review = {
    ...base,
    id: 'reject',
    type: 'review',
    status: 'succeeded',
    review: { verdict: 'changes_requested' },
    reviewOf: { checksRunId: 'check', buildRunIds: ['edit'] }
  };
  const reply = {
    ...base,
    type: 'execute',
    allowEdits: true,
    goalChange: { before: 'tree', after: 'tree', paths: [] }
  };
  const run = ([build, check, rejection, answer]) =>
    reconsiderGoal(ticket, phase, answer, check, [build, check, rejection]);
  const rows = [edit, checks, review, reply];
  assert.deepEqual(run(rows), { checksRunId: 'check', checks: 'Host observations', reconsidering: 'reject' });
  for (const [index, patch] of [
    [0, { claimCheck: { passed: false } }],
    [1, { id: 'other' }],
    [1, { missionId: 'other' }],
    [1, { report: { passed: true, tree: 'new' } }],
    [2, { revision: 4 }],
    [2, { verificationRoute: {} }],
    [2, { reviewOf: { ...review.reviewOf, truncated: true } }],
    [3, { goalChange: { before: 'new', after: 'tree', paths: [] } }]
  ]) {
    const altered = structuredClone(rows);
    Object.assign(altered[index], patch);
    assert.throws(() => run(altered), /Cannot reconsider/);
  }
  assert.equal(reconsiderGoal({ ...ticket, goalRunId: null }, phase, reply, checks, rows), undefined);
});
test('review test counts are host observations only', () => {
  const counts = status =>
    goalTestEvidence(
      { previousProjectId: 'prior', inheritedTests: 30 },
      { checks: [{ tests: { status, count: 31 } }] }
    );
  assert.equal(counts('missing'), '');
  assert.match(counts('observed'), /Previous delivered build passed 30 tests.*Current ticket passed 31 tests/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { goalRepairPlan } from '../lib/goal-replan.mjs';
import { goalMissions, goalRoadmap, prioritizeGoalJobs } from '../lib/goal-roadmap.mjs';
const ticket = (id, dependencies = []) => ({
  id,
  dependencies,
  goalRunId: 'scope',
  goalGraph: true,
  projectId: 'project',
  revision: 1,
  phases: [{ id: 'p', status: 'pending' }],
  questions: [],
  status: 'ready'
});
const plan = [
  ticket('ordinary'),
  ticket('repair'),
  ticket('consumer', ['repair']),
  ticket('next', ['ordinary']),
  ticket('join', ['next', 'consumer'])
];
const mission = {
  status: 'running',
  projectId: 'project',
  goalRunId: 'scope',
  ticketIds: plan.map(t => t.id),
  runId: 'mission',
  roadmap: goalRoadmap(plan)
};
const queue = plan.map(t => ({
  id: 'job-' + t.id,
  projectId: 'project',
  missionId: 'mission',
  ticketId: t.id,
  status: 'queued',
  runIds: []
}));
const run = {
  id: 'bad',
  status: 'failed',
  type: 'verification',
  ticketId: 'repair',
  queueId: 'job-repair',
  projectId: 'project',
  phaseId: 'p',
  revision: 1,
  missionId: 'mission',
  postBuild: {},
  report: { passed: false },
  endedAt: '2026-01-02T00:00:00Z'
};
const active = { ...queue[1], status: 'running', activeRunId: run.id, runIds: [run.id] };
const recovery = {
  ...active,
  ...goalRepairPlan(active, plan[1], run, mission),
  activeRunId: 'fix',
  runIds: [run.id, 'fix']
};
const proof = ticket => ({
  ...ticket,
  status: 'review',
  verified: { revision: 1 },
  workCopy: { status: 'active', path: '/copy' },
  phases: [{ id: 'p', status: 'completed' }]
});
const progress = (ticket = plan[1], job = recovery, goal = mission) =>
  goalMissions([goal], plan.with(1, ticket), queue.with(1, job), false)[0].progress;

test('a recovery schedule is bound to the exact failed gate and cannot authorize new work', () => {
  assert.equal(recovery.goalReplans.length, 1);
  for (const patch of [
    { status: 'succeeded' },
    { report: { passed: true } },
    { postBuild: null },
    { id: 'other' },
    { missionId: 'stale' },
    { revision: 2 },
    { phaseId: 'later' },
    { queueId: 'other' }
  ]) {
    assert.deepEqual(goalRepairPlan(active, plan[1], { ...run, ...patch }, mission), {});
  }
  for (const patch of [
    { status: 'paused' },
    { pauseRequested: true },
    { manualPause: true },
    { activeRunId: 'new' },
    { goalReplans: recovery.goalReplans }
  ]) {
    assert.deepEqual(goalRepairPlan({ ...active, ...patch }, plan[1], run, mission), {});
  }
  assert.deepEqual(goalRepairPlan(active, plan[1], run, { ...mission, ownerStopped: true }), {});
  assert.deepEqual(progress(plan[1], { ...recovery, missionId: 'old' }).replans, []);
  assert.deepEqual(progress({ ...plan[1], revision: 2 }).replans, []);
  assert.deepEqual(progress(plan[1], { ...recovery, runIds: ['unrelated'] }).replans, []);
});

test('host evidence moves the critical path and stages without satisfying a dependency or editing the plan', () => {
  const original = JSON.stringify(mission);
  assert.deepEqual(progress(plan[1], queue[1]).criticalPath, ['ordinary', 'next', 'join']);
  const repair = progress();
  assert.deepEqual(repair.criticalPath, ['repair', 'consumer', 'join']);
  assert.equal(repair.replans[0].stage, 'repair');
  assert.deepEqual(repair.rows[2].waitingFor, ['repair']);
  for (const [key, stage] of [
    ['checksPending', 'checks'],
    ['reviewPending', 'review']
  ]) {
    const state = progress({ ...plan[1], phases: [{ ...plan[1].phases[0], [key]: {} }] });
    assert.equal(state.replans[0].stage, stage);
    assert.deepEqual(state.rows[2].waitingFor, ['repair']);
  }
  assert.equal(progress(proof(plan[1])).replans[0].stage, 'verified');
  assert.equal(JSON.stringify(mission), original);
});

test('a repaired input changes actual dispatch order, without moving unrelated work or overriding the fairness turn', () => {
  const current = plan.with(0, proof(plan[0])).with(1, proof(plan[1]));
  const byId = new Map(current.map(t => [t.id, t]));
  const original = { ...queue[0], status: 'completed', runIds: ['build'] };
  const next = { ...queue[3] },
    consumer = { ...queue[2] },
    other = { ...queue[0], projectId: 'unrelated', missionId: null };
  function order(parent, extra = []) {
    const runnable = [next, other, consumer];
    prioritizeGoalJobs(
      runnable,
      [original, parent, ...extra, ...runnable],
      byId,
      () => mission,
      () => 1
    );
    return runnable;
  }
  const parent = { ...recovery, status: 'completed' };
  assert.deepEqual(order({ ...parent, goalReplans: [] }), [next, other, consumer]);
  assert.deepEqual(order(parent), [consumer, other, next]);
  assert.deepEqual(order(parent, [{ ...queue[4], runIds: ['extra'] }]), [next, other, consumer]);
});

test('split work accepts only ticket criterion IDs and distinct locations on the first review', () => {
  const subject = { ...plan[1], acceptance: 'First\nSecond', phases: [{ ...plan[1].phases[0], reviewFailures: 1 }] };
  const findings = [
    { severity: 'major', file: 'one.js', breaks: 'AC1' },
    { severity: 'blocker', file: 'two.js', breaks: 'AC2' }
  ];
  const criteria = findings.map(f => ({ id: f.breaks, status: 'not_met' }));
  const review = {
    ...run,
    type: 'review',
    status: 'succeeded',
    reviewOf: { checksRunId: 'check' },
    review: { verdict: 'changes_requested', criteria, findings }
  };
  const split = (item = review, t = subject) => goalRepairPlan(active, t, item, mission).goalReplans[0].split;
  assert.deepEqual(split(), [['AC2'], ['AC1']]);
  assert.equal(split({ ...review, reviewOf: { ...review.reviewOf, truncated: true } }), undefined);
  assert.equal(split(review, { ...subject, phases: [{ ...subject.phases[0], reviewFailures: 2 }] }), undefined);
  for (const patch of [{ file: 'one.js' }, { severity: 'minor' }, { breaks: 'AC9' }, { breaks: 'arbitrary' }]) {
    assert.equal(
      split({ ...review, review: { ...review.review, findings: [findings[0], { ...findings[1], ...patch }] } }),
      undefined
    );
  }
});

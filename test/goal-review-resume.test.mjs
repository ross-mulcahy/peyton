import assert from 'node:assert/strict';
import test from 'node:test';
import { remainingReview, reviewContinuation } from '../lib/goal-review-resume.mjs';
import { ticketBudgetReason } from '../lib/mission-budget.mjs';

function example() {
  const run = {
    phaseId: 'phase',
    missionId: 'mission',
    ticketId: 'final',
    queueId: 'job',
    revision: 1,
    status: 'succeeded'
  };
  return {
    state: { goalRunId: 'plan', runId: 'mission' },
    job: {
      id: 'job',
      status: 'paused',
      mode: 'continue',
      accessMode: 'inherit',
      waitingOn: 'external',
      budgetHeld: true,
      missionId: 'mission',
      activeRunId: 'review',
      runIds: ['edit', 'test', 'review']
    },
    ticket: {
      id: 'final',
      condition: 'review_pending',
      revision: 1,
      status: 'ready',
      workCopy: { status: 'active' },
      goalFinal: true,
      goalRunId: 'plan',
      phases: [{ id: 'phase', reviewPending: { buildRunId: 'edit', checksRunId: 'test', revision: 1 } }]
    },
    review: {
      ...run,
      id: 'review',
      type: 'review',
      status: 'cancelled',
      error: ticketBudgetReason,
      allowEdits: false,
      reviewOf: { truncated: false, checksRunId: 'test', buildRunIds: ['edit'] },
      efficiency: { promptBytes: 48000 },
      usage: { inputTokens: 15000 }
    },
    checks: { ...run, id: 'test', type: 'verification', report: { passed: true, tree: 'checked' } },
    build: { ...run, id: 'edit', type: 'execute', goalChange: { after: 'checked' } },
    remaining: 32000
  };
}

test('only the exact checked final edit can receive a bounded independent review', () => {
  assert.deepEqual(remainingReview(example()), {
    ticketId: 'final',
    reviewId: 'review',
    checksRunId: 'test',
    buildRunId: 'edit'
  });
  for (const change of [
    x => x.remaining--,
    x => x.review.efficiency.promptBytes++,
    x => delete x.review.usage,
    x => (x.review.reviewOf.truncated = true),
    x => (x.review.allowEdits = true),
    x => (x.review.benchmarkTextOnly = true),
    x => (x.review.error = 'Stopped by you.'),
    x => (x.review.review = { verdict: 'changes_requested' }),
    x => (x.checks.report.passed = false),
    x => (x.build.goalChange.after = 'other'),
    x => (x.checks.queueId = 'other'),
    x => x.job.runIds.push('later'),
    x => (x.job.manualPause = true),
    x => (x.job.approval = {}),
    x => (x.job.pauseRequested = true),
    x => (x.job.budgetHeld = false),
    x => (x.job.accessMode = 'approved'),
    x => x.ticket.revision++,
    x => (x.ticket.goalFinal = false),
    x => (x.ticket.restoredAt = 'now'),
    x => (x.ticket.executionBlocker = {}),
    x => (x.ticket.phases[0].reviewPending.checksRunId = 'other')
  ]) {
    const candidate = example();
    change(candidate);
    assert.equal(remainingReview(candidate), undefined, String(change));
  }
});

test('owner stops, prior reservations and paused queues prevent automatic review dispatch', () => {
  const state = {
    ...example().state,
    level: 'L3',
    status: 'stopped',
    scoped: true,
    limits: { localWorkers: true, subscriptionOnly: true },
    stopKind: 'stopped',
    stopReason: 'Build held. Budget',
    waiting: [{ on: 'external', reason: ticketBudgetReason }]
  };
  const app = { hasActive: () => false, queue: { preferences: () => ({ paused: false }) } };
  for (const patch of [
    { ownerStopped: true },
    { reviewContinuation: { reviewId: 'old' } },
    { status: 'running' },
    { waiting: [] },
    { stopKind: 'failed' },
    { delivery: {} },
    { limits: {} }
  ])
    assert.equal(reviewContinuation(app, { ...state, ...patch }, Date.now()), undefined);
  assert.equal(
    reviewContinuation({ ...app, queue: { preferences: () => ({ paused: true }) } }, state, Date.now()),
    undefined
  );
});

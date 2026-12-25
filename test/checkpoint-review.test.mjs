import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldYield } from '../lib/session-usage.mjs';
import { verificationAssessment, turnAllowance, ticketBudgetReason, retryBudgetHold } from '../lib/mission-budget.mjs';
import { checkpointCandidate, stageCheckpoint } from '../lib/checkpoint-review.mjs';
import { verificationStamp } from '../lib/autonomy.mjs';
import { instrumentBuild } from '../lib/inbox-adapter.mjs';
import { checkBuildInbox } from '../lib/build-inbox.mjs';
import { inboxCandidate } from '../lib/authenticated-pair.mjs';

const project = {
  id: 'p',
  autonomy: 'L4',
  isolation: 'ticket',
  path: '/root',
  folderAccess: { mode: 'read-write', path: '/root' },
  testProfile: { enabled: true }
};
const ticket = {
  id: 'a',
  projectId: 'p',
  revision: 1,
  phases: [{ id: 'p1', name: 'Build', status: 'pending' }],
  status: 'ready',
  condition: 'cancelled',
  questions: [],
  workCopy: { status: 'active', folder: '/root', path: '/copy' }
};
const job = {
  id: 'j',
  ticketId: 'a',
  projectId: 'p',
  mode: 'continue',
  status: 'paused',
  accessMode: 'inherit',
  activeRunId: 'b'
};
const run = {
  id: 'b',
  ticketId: 'a',
  projectId: 'p',
  queueId: 'j',
  allowEdits: true,
  type: 'execute',
  status: 'cancelled',
  error: ticketBudgetReason,
  tokenAllowance: 90000,
  phaseId: 'p1',
  revision: 1,
  provider: 'codex',
  activityLedger: { files: ['source'] },
  sourceCheckpoint: { sha: 'd'.repeat(40), branch: 'peyton/PT-a', changed: true },
  context: { project: { localWorkers: true, path: '/copy' } }
};
const mission = {
  status: 'running',
  level: 'L4',
  startedAt: '2026',
  ticketIds: ['a', 'b'],
  limits: { maxTokens: 400000, ticketTokens: 250000, localWorkers: true, subscriptionOnly: true }
};

test('a growing context yields before the next batch and preserves review headroom', () => {
  assert.equal(verificationAssessment(mission, 'a'), true);
  assert.equal(verificationAssessment({ ...mission, status: 'stopped' }, 'a'), false);
  assert.equal(verificationAssessment(mission, 'unselected'), false);
  assert.equal(verificationAssessment({ ...mission, limits: {} }, 'a'), false);
  assert.equal(turnAllowance(mission, [], 'a', true), 150000);
  assert.equal(shouldYield(99000, 74000, 150000), false);
  assert.equal(shouldYield(124000, 99000, 150000), true);
  const runs = [{ ticketId: 'a', startedAt: '2026', usage: { inputTokens: 123000, outputTokens: 1000 } }];
  assert.equal(turnAllowance(mission, runs, 'a', false), 126000);
  runs.push({ ticketId: 'a', startedAt: '2026', usage: { inputTokens: 94000, outputTokens: 3000 } });
  assert.match(retryBudgetHold(mission, runs, ticket, 'p1', 'review'), /allowance/);
  assert.equal(retryBudgetHold(mission, runs, ticket, 'p1', 'verification'), '');
  assert.equal(turnAllowance(mission, runs, 'b', false), 179000);
});

test('only a budget interruption in the same isolated copy can stage the checkpoint', () => {
  const cp = checkpointCandidate({}, project, ticket, job, run);
  assert.equal(cp.sha, run.sourceCheckpoint.sha);
  for (const patch of [
    { error: 'Cancelled by owner' },
    { revision: 2 },
    { allowEdits: false },
    { sourceCheckpoint: null },
    { failureKind: 'test_integrity' },
    { activityLedger: null }
  ])
    assert.equal(checkpointCandidate({}, project, ticket, job, { ...run, ...patch }), undefined);
  for (const patch of [{ manualPause: true }, { pauseRequested: true }, { activeRunId: 'new' }, { mode: 'one' }])
    assert.equal(checkpointCandidate({}, project, ticket, { ...job, ...patch }, run), undefined);
  assert.equal(checkpointCandidate({}, project, { ...ticket, questions: [{}] }, job, run), undefined);
  const writes = {};
  stageCheckpoint({ put: (k, v) => (writes[k] = v) }, ticket, job, cp);
  assert.equal(writes.tickets.phases[0].checksPending.reviewAfter, true);
  assert.equal(writes.queue.status, 'queued');
  assert.equal(writes.queue.approval, null);
  assert.equal(writes.tickets.verified, undefined);
  const v = {
    type: 'verification',
    id: 'v',
    ticketId: 'a',
    revision: 1,
    status: 'succeeded',
    report: { passed: true, checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 1 } }] },
    postBuild: { buildRunId: run.id, checkpoint: cp }
  };
  const r = {
    ...v,
    id: 'r',
    type: 'review',
    reviewOf: { checkpoint: cp, buildRunIds: [run.id] },
    review: { verdict: 'approve', criteria: [{ id: 'AC1', status: 'met', evidence: 'app.js:1' }] }
  };
  assert.equal(verificationStamp(ticket, [run, v, r]).checkpoint, cp.sha);
  for (const list of [
    [run, v],
    [run, r, v],
    [run, { ...v, report: { passed: false } }, r],
    [run, v, { ...r, review: { verdict: 'changes_requested' } }],
    [run, v, r, { ...run, id: 'later' }]
  ])
    assert.equal(verificationStamp(ticket, list), null);
});

test('per-build authorization never borrows a pair, a repair trial or another ticket', async () => {
  const source = instrumentBuild('@main\n@MainActor\nstruct PeytonMail: App {\n}');
  assert.match(source, /--peyton-inbox-check/);
  assert.doesNotMatch(source, /KeychainProbe|mark_read/);
  assert.throws(() => instrumentBuild('unknown entry'));
  const images = instrumentBuild(
    '@main\n@MainActor\nstruct PeytonMail: App {\n}\nstatic func document(fragment: String, showImages: Bool, demo: Bool = false)'
  );
  assert.match(images, /fragment: fragment, showImages: false/);
  assert.match(images, /img:not\(\[data-remote-src\]\),\[srcset\]/);
  assert.match(images, /e.currentSrc \|\| e.getClientRects/);
  assert.doesNotMatch(images, /showImages: true|action: "send"/);
  assert.doesNotMatch(source, /showImages: false/);
  assert.equal(inboxCandidate({}, { buildInbox: 'approved', inboxPolicy: 'active' }, project, [ticket]), undefined);
  for (const patch of [
    { trial: true },
    { conflictRepair: {} },
    { ticketIds: ['b'] },
    { status: 'stopped' },
    { buildInbox: null }
  ]) {
    const app = { autopilot: { status: () => ({ ...mission, buildInbox: 'approved', ...patch }) } };
    const report = { passed: true, checks: [{ kind: 'native-smoke', passed: true, nativeBuild: '12' }] };
    await checkBuildInbox(app, '/', project, [ticket], report, AbortSignal.timeout(1000));
    assert.equal(report.checks.length, 1);
  }
});

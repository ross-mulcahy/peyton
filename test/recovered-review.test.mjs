import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveredProof } from '../lib/recovered-review.mjs';
import { verificationStamp, dispatchBlockers } from '../lib/autonomy.mjs';
import { workerAllowance, retryBudgetHold } from '../lib/mission-budget.mjs';
import { tokenCounter, monitorSession } from '../lib/session-usage.mjs';
import { queueReview } from '../lib/outcome-autopilot.mjs';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const ticket = {
  id: 'a',
  projectId: 'p',
  revision: 2,
  status: 'review',
  questions: [],
  phases: [
    { id: 'build', status: 'completed' },
    { id: 'v', status: 'completed', evidence: 'signed' }
  ],
  recoveryReceipt: {
    revision: 2,
    missionId: 'm',
    runId: 'v1',
    previousBlocker: { runId: 'block' },
    summary: 'signed',
    phaseId: 'v'
  }
};
const base = { ticketId: 'a', revision: 2 };
const build = {
  ...base,
  id: 'b',
  type: 'execute',
  status: 'failed',
  artifacts: [{ kind: 'diff' }],
  claimCheck: { passed: false, failures: ['diagnostic'], mismatches: [{}], recorded: { truncated: false } }
};
const check = {
  ...base,
  id: 'v1',
  type: 'verification',
  status: 'succeeded',
  endedAt: '2026-03-01',
  report: {
    passed: true,
    checks: [{ kind: 'native-smoke', passed: true }],
    source: { sha256: 'src' },
    targets: { sha256: 'bin' }
  }
};
const spec = { runId: 'v1', source: 'src', targets: 'bin' };
const record = {
  ticketId: 'a',
  projectId: 'p',
  receipt: {
    missionId: 'm',
    sourceRunId: 'block',
    summary: 'signed',
    passed: true,
    resolved: true,
    phaseCompleted: true,
    completedAt: '2026-03-02'
  }
};
test('fresh evidence routes the original change to review without rewriting a rejected claim', () => {
  const proof = recoveredProof(ticket, build, [build, check], record, spec);
  assert.ok(proof);
  let queued;
  queueReview(
    { atomic: f => f(), put: (_, t) => (queued = t) },
    { enqueue: () => ({ id: 'job' }) },
    { projectId: 'p' },
    ticket,
    { phaseId: 'build', buildRunId: 'b', proof },
    () => {}
  );
  assert.equal(queued.phases[0].reviewPending.checksRunId, 'v1');
  assert.equal(queued.phases[1].status, 'completed');
  assert.equal(queued.verified, undefined);
  const review = {
    ...base,
    type: 'review',
    status: 'succeeded',
    id: 'r',
    reviewOf: { recovered: proof, buildRunIds: ['b'] },
    review: { verdict: 'approve', criteria: [{ id: 'AC1', status: 'met', evidence: 'app.js:1' }] }
  };
  const history = [build, check, review];
  const verified = verificationStamp(ticket, history);
  assert.equal(verified.recoveryMissionId, 'm');
  assert.equal(build.claimCheck.passed, false);
  for (const runs of [
    [build, check],
    [...history, { ...build, id: 'new' }],
    [...history, { ...check, id: 'other' }],
    [build, check, { ...review, review: { verdict: 'changes_requested' } }]
  ])
    assert.equal(verificationStamp(ticket, runs), null);
  const child = { id: 'c', dependencies: ['a'] },
    project = { autonomy: 'L4' };
  assert.equal(dispatchBlockers(child, [ticket], project).length, 1);
  assert.equal(dispatchBlockers(child, [{ ...ticket, verified }], project).length, 0);
  assert.equal(dispatchBlockers(child, [{ ...ticket, verified, questions: [{}] }], project).length, 1);
});
test('recovery requires matching host evidence without other claim or integrity failures', () => {
  for (const [b, c, r] of [
    [{ ...build, failureKind: 'test_integrity' }, check, record],
    [{ ...build, claimCheck: { ...build.claimCheck, failures: ['one', 'two'] } }, check, record],
    [build, { ...check, id: 'other' }, record],
    [build, check, { ...record, ticketId: 'b' }],
    [build, check, { ...record, receipt: { ...record.receipt, outstanding: ['audit'] } }]
  ])
    assert.equal(recoveredProof(ticket, b, [b, c], r, spec), undefined);
  assert.equal(recoveredProof(ticket, build, [build, check, { type: 'review' }], record, spec), undefined);
});
test('L4 ticket allowance counts implementation, decision and review across phases and leaves local checks available', () => {
  const mission = {
    ticketIds: ['a', 'b'],
    level: 'L4',
    status: 'running',
    startedAt: '2026',
    limits: { maxTokens: 5000, ticketTokens: 3000 }
  };
  const runs = ['execute', 'decision', 'review'].map(type => ({
    ...base,
    type,
    startedAt: '2026',
    usage: { inputTokens: 900, outputTokens: 100 }
  }));
  assert.equal(workerAllowance(mission, runs, 'a'), 0);
  assert.equal(workerAllowance(mission, runs, 'b'), 2000);
  assert.equal(workerAllowance(mission, runs, 'c'), undefined);
  for (const type of ['review', 'decision', 'execute'])
    assert.match(retryBudgetHold(mission, runs, ticket, 'phase', type), /allowance/);
  assert.equal(retryBudgetHold(mission, runs, ticket, 'phase', 'verification'), '');
});
test('only the dispatched session can report in-flight numeric counters', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'counter-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const date = new Date(),
    folder = join(
      dir,
      String(date.getFullYear()),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0')
    );
  await mkdir(folder, { recursive: true });
  const id = randomUUID(),
    line = JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: 990, output_tokens: 25, private: 'hidden' } }
      }
    });
  assert.equal(tokenCounter('bad'), undefined);
  assert.equal(tokenCounter(JSON.stringify({ type: 'user', text: line })), undefined);
  assert.equal(
    monitorSession('../', 1000, () => assert.fail(), dir),
    undefined
  );
  await writeFile(join(folder, 'rollout-run-' + id + '.jsonl'), line + '\n');
  const usage = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('missing counter')), 4000);
    const close = monitorSession(
      id,
      1000,
      usage => {
        clearTimeout(timer);
        resolve(usage);
      },
      dir
    );
    t.after(() => {
      clearTimeout(timer);
      close();
    });
  });
  assert.deepEqual(usage, { input_tokens: 990, output_tokens: 25 });
});

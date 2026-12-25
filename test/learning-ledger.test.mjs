import test from 'node:test';
import assert from 'node:assert/strict';
import { learningLedger, firstPassByRun } from '../lib/learning-ledger.mjs';
import { learningMarkup } from '../public/learning.js';

const now = Date.parse('2026-12-10T12:00:00Z');
const usage = (input, output, cached) => ({
  inputTokens: input,
  outputTokens: output,
  ...(cached === undefined ? {} : { cachedInputTokens: cached, uncachedInputTokens: input - cached })
});
const phases = [
  { id: 'p1', name: 'Build', status: 'completed' },
  { id: 'p2', name: 'Verify', status: 'completed' }
];

// Ticket A: build failed Peyton's checks once, then the fix passed checks and review; accepted first time.
// Ticket B: clean build, verified, but the owner sent it back; the second attempt was accepted.
function fixture() {
  const tickets = [
    {
      id: 'a',
      title: 'Parse durations',
      workspace: 'personal',
      projectId: 'proj',
      status: 'done',
      revision: 1,
      phases,
      reviews: [{ decision: 'accept', at: '2026-12-08T10:00:00Z', revision: 1 }]
    },
    {
      id: 'b',
      title: 'Receipt <totals>',
      workspace: 'personal',
      projectId: 'proj',
      status: 'done',
      revision: 1,
      phases,
      reviews: [
        {
          decision: 'request_changes',
          feedback: 'Totals must round to cents.',
          phaseId: 'p1',
          revision: 1,
          runIds: ['b1', 'b2', 'b3'],
          at: '2026-12-09T09:00:00Z'
        },
        { decision: 'accept', at: '2026-12-09T12:00:00Z', revision: 1 }
      ]
    },
    { id: 'c', title: 'Other space', workspace: 'work', projectId: 'w', status: 'done', phases, reviews: [] }
  ];
  const run = (id, ticketId, minute, extra) => ({
    id,
    ticketId,
    projectId: 'proj',
    revision: 1,
    phaseId: 'p1',
    startedAt: new Date(Date.parse('2026-12-08T09:00:00Z') + minute * 60000).toISOString(),
    status: 'succeeded',
    ...(extra.type === 'execute'
      ? { result: { outcome: 'completed', evidence: { filesChanged: ['fixture.js'] } } }
      : {}),
    ...(extra.type === 'verification' && !extra.status
      ? { report: { passed: true, checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 1 } }] } }
      : {}),
    ...extra
  });
  const runs = [
    run('a1', 'a', 0, {
      type: 'execute',
      provider: 'codex',
      model: 'm1',
      effort: 'medium',
      phaseName: 'Build',
      allowEdits: true,
      claimCheck: { passed: true },
      usage: usage(1000, 100, 800),
      efficiency: { promptBytes: 4000 },
      artifacts: [{ kind: 'changed-files' }]
    }),
    run('a2', 'a', 1, {
      type: 'verification',
      provider: 'local',
      postBuild: { buildRunId: 'a1' },
      status: 'failed',
      error: 'npm test failed: 2 failing'
    }),
    run('a3', 'a', 2, {
      type: 'execute',
      provider: 'codex',
      model: 'm1',
      effort: 'medium',
      phaseName: 'Build',
      allowEdits: true,
      claimCheck: { passed: true },
      usage: usage(500, 50, 400),
      efficiency: { promptBytes: 6000 }
    }),
    run('a4', 'a', 3, { type: 'verification', provider: 'local', postBuild: { buildRunId: 'a3' } }),
    run('a5', 'a', 4, {
      type: 'review',
      provider: 'deepseek',
      usage: usage(2000, 200, 0),
      billing: { accountedUsd: 0.01 },
      reviewOf: { buildRunIds: ['a3'] },
      review: {
        verdict: 'approve',
        criteria: [{ id: 'AC1', status: 'met', evidence: 'The regression passed.' }],
        findings: [],
        followUps: 0
      }
    }),
    run('b1', 'b', 10, {
      type: 'execute',
      provider: 'codex',
      model: 'm2',
      effort: 'low',
      phaseName: 'Build',
      allowEdits: true,
      claimCheck: { passed: true },
      usage: usage(800, 80),
      result: { outcome: 'completed', evidence: { filesChanged: ['totals.js'] } }
    }),
    run('b2', 'b', 11, { type: 'verification', provider: 'local', postBuild: { buildRunId: 'b1' } }),
    run('b3', 'b', 12, {
      type: 'review',
      provider: 'deepseek',
      usage: usage(1000, 100, 500),
      reviewOf: { buildRunIds: ['b1'] },
      review: {
        verdict: 'approve',
        criteria: [{ id: 'AC1', status: 'met', evidence: 'The regression passed.' }],
        findings: [],
        followUps: 0
      }
    }),
    run('b4', 'b', 1500, {
      type: 'execute',
      provider: 'codex',
      model: 'm2',
      effort: 'low',
      phaseName: 'Build',
      allowEdits: true,
      claimCheck: { passed: false, failures: ['Command npm test was not run.'] },
      usage: usage(300, 30)
    }),
    run('c1', 'c', 0, { type: 'execute', provider: 'codex', usage: usage(99999, 1) })
  ];
  return { tickets, runs };
}

test('learning ledger measures first-time acceptance, rework and verified rejections from existing records', () => {
  const { tickets, runs } = fixture();
  const before = structuredClone({ tickets, runs });
  const ledger = learningLedger({ tickets, runs, workspace: 'personal', now });
  assert.deepEqual({ tickets, runs }, before, 'derived on read, never rewrites history');
  const t = ledger.totals;
  assert.equal(t.acceptedTickets, 2);
  assert.equal(t.firstTimeRate, 0.5);
  assert.equal(t.fixLoopRate, 1, 'A failed checks, B had a claim-check failure');
  assert.equal(t.verifiedRejections, 1, 'B was verified when the owner sent it back');
  // A: 1100 + 550 + 2200 = 3850, rework = a1 (sent back by checks) 1100.
  // B: 880 + 1100 + 330 = 2310, rework = b1 + b3 (reopened by owner) 1980 + b4 (claim check) 330.
  assert.equal(t.tokensPerAccepted, Math.round((3850 + 2310) / 2));
  assert.equal(t.reworkShare, (1100 + 2310) / (3850 + 2310));
  assert.equal(t.workerCacheRate, (800 + 400) / (1000 + 500), 'workers without cache reports are left out');
  assert.equal(t.reviewerCacheRate, 500 / 3000);
  assert.equal(t.buildFirstPassRate, 2 / 4, 'a3 and b1 passed the gates; a1 failed checks, b4 failed claims');
});

test('learning ledger ranks build attempts by first-pass rate and keeps Spaces apart', () => {
  const { tickets, runs } = fixture();
  const ledger = learningLedger({ tickets, runs, workspace: 'personal', now });
  const m1 = ledger.modelOutcomes.find(m => m.model === 'm1');
  const m2 = ledger.modelOutcomes.find(m => m.model === 'm2');
  assert.equal(m1.attempts, 2);
  assert.equal(m1.firstPassRate, 0.5);
  assert.equal(m2.firstPassRate, 0.5);
  assert.equal(m1.acceptedTickets, 1);
  assert.ok(!ledger.modelOutcomes.some(m => m.model === 'default'), 'work Space run excluded');
  assert.deepEqual(ledger.promptBytesByPhase, [{ phase: 'build', runs: 2, meanBytes: 5000 }]);
  assert.deepEqual(
    ledger.signals.map(s => s.kind),
    ['claim_check', 'owner_rejected_verified', 'checks_failed']
  );
  assert.equal(ledger.trend.length, 1);
  assert.equal(ledger.trend[0].week, '2026-12-07');
  assert.equal(
    learningLedger({ tickets, runs, workspace: 'personal', projectId: 'other', now }).totals.acceptedTickets,
    0
  );
});

test('learning view escapes ticket text and handles an empty ledger', () => {
  const { tickets, runs } = fixture();
  const markup = String(learningMarkup(learningLedger({ tickets, runs, workspace: 'personal', now })));
  assert.match(markup, /Receipt &lt;totals&gt;/);
  assert.match(markup, /<caption>Weekly trend<\/caption>/);
  assert.match(String(learningMarkup(learningLedger({ tickets: [], runs: [], now }))), /No accepted tickets yet/);
});

test('valid stops, missed gates and interruptions never inflate the first-pass score', () => {
  const { runs } = fixture();
  const [build, check, review] = runs.slice(2, 5);
  assert.deepEqual([...firstPassByRun([build, check, review])], [[build.id, true]]);
  for (const patch of [
    { result: { outcome: 'blocked' } },
    { result: { outcome: 'needs_input' } },
    { status: 'cancelled' },
    { claimCheck: undefined }
  ])
    assert.equal(firstPassByRun([{ ...build, ...patch }, check, review]).size, 0);
  for (const subset of [
    [build],
    [build, check],
    [build, review],
    [build, { ...review, startedAt: check.startedAt }, check],
    [build, check, { ...review, reviewOf: { buildRunIds: ['old'] } }],
    [build, { ...check, revision: 0 }, review],
    [build, { ...check, report: { passed: true } }, review]
  ])
    assert.equal(firstPassByRun(subset).size, 0);
  const failed = { ...check, id: 'failed', status: 'failed' };
  assert.deepEqual([...firstPassByRun([build, failed, check, review])], [[build.id, false]]);
});

test('a budget yield that saved a working checkpoint does not automatically count as wasted work', async () => {
  const { ticketBudgetReason } = await import('../lib/mission-budget.mjs');
  const { runs, tickets } = fixture();
  const [build, check] = runs.slice(2, 4);
  const yielded = { ...build, status: 'cancelled', error: ticketBudgetReason, sourceCheckpoint: { changed: true } };
  const ledger = learningLedger({ tickets: [tickets[0]], runs: [yielded, check], workspace: 'personal', now });
  assert.equal(ledger.totals.reworkShare, 0);
  assert.equal(ledger.totals.buildFirstPassRate, null);
});

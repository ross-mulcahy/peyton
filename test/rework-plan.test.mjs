import test from 'node:test';
import assert from 'node:assert/strict';
import { feedbackItems, reworkPlan, reworkPlanMarkup } from '../public/rework-plan.js';

const phases = [
  { id: 'b', name: 'Build', status: 'pending', assignment: { provider: 'codex', model: 'gpt-x' } },
  { id: 'v', name: 'Verify', status: 'pending' }
];
const review = {
  id: 'r1',
  decision: 'request_changes',
  feedback: '- Make the button blue\n- Keep the <title> short',
  screenshotIds: ['s1'],
  phaseId: 'b',
  restartQueueId: 'q1',
  at: '2026-12-10T10:00:00.000Z'
};
const ticket = (extra = {}) => ({ id: 't', status: 'ready', provider: 'codex', phases, reviews: [review], ...extra });

test('feedback splits into one change per line, list item or sentence', () => {
  assert.deepEqual(feedbackItems('- One\n* Two\n3. Three\n\n'), ['One', 'Two', 'Three']);
  assert.deepEqual(feedbackItems('The header is too big. Move the logo left! Fine otherwise.'), [
    'The header is too big.',
    'Move the logo left!',
    'Fine otherwise.'
  ]);
  assert.deepEqual(feedbackItems('use v1.2 here'), ['use v1.2 here']);
  assert.equal(feedbackItems(Array.from({ length: 20 }, (_, i) => `item ${i}`).join('\n')).length, 12);
});

test('a change request shows the changes, phases to rerun, worker and queue state', () => {
  const plan = reworkPlan(ticket(), { runs: [], queue: [{ id: 'q1', status: 'queued' }] });
  assert.deepEqual(plan.items, ['Make the button blue', 'Keep the <title> short']);
  assert.deepEqual(plan.rerun, ['Build', 'Verify']);
  assert.equal(plan.worker, 'Codex · gpt-x');
  assert.equal(plan.stage, 'queued');
  const markup = reworkPlanMarkup(plan);
  assert.match(markup, /Next build: what will change/);
  assert.match(markup, /reruns Build → Verify/);
  assert.match(markup, /Keep the &lt;title&gt; short/);
  assert.match(markup, /with 1 screenshot\)/);
  assert.match(
    reworkPlanMarkup(
      reworkPlan(ticket(), { queue: [{ id: 'q1', status: 'queued' }], queueSettings: { paused: true } })
    ),
    /queue dispatch is paused/
  );
  assert.equal(
    reworkPlan(ticket(), { runs: [], queue: [{ id: 'q1', status: 'paused', reason: 'Paid approval needed.' }] }).reason,
    'Paid approval needed.'
  );
});

test('the plan follows the rework and reports what Build changed when it is back for review', () => {
  const run = { ticketId: 't', type: 'execute', phaseId: 'b', startedAt: '2026-12-10T10:01:00.000Z' };
  assert.equal(reworkPlan(ticket(), { runs: [{ ...run, status: 'running' }], queue: [] }).stage, 'running');
  const done = ticket({
    status: 'review',
    phases: phases.map(p => ({ ...p, status: 'completed' }))
  });
  const plan = reworkPlan(done, {
    runs: [
      { ...run, startedAt: '2026-12-09T00:00:00.000Z', status: 'succeeded', result: { summary: 'old' } },
      { ...run, status: 'succeeded', result: { summary: 'Button is now blue.' } }
    ],
    queue: []
  });
  assert.equal(plan.stage, 'ready');
  assert.equal(plan.report, 'Button is now blue.');
  assert.match(reworkPlanMarkup(plan), /Your feedback and what changed/);
});

test('no plan without a current change request', () => {
  assert.equal(reworkPlan(ticket({ reviews: [] }), {}), null);
  assert.equal(reworkPlan(ticket({ status: 'done' }), {}), null);
  assert.equal(reworkPlan(ticket({ reviews: [review, { ...review, decision: 'accept' }] }), {}), null);
  assert.equal(reworkPlanMarkup(null), '');
});

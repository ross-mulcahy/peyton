import test from 'node:test';
import assert from 'node:assert/strict';
import { plainReason, nextStep, todoList, unblockedBy } from '../public/next-step.js';
import { ticketStatusSummary } from '../public/ui-state.js';
import { planChangedReason } from '../lib/queue.mjs';

// Reason texts as Peyton writes them today (lib/queue.mjs, lib/store.mjs, lib/autopilot.mjs) and as workers
// reported them in a real project.
test('known queue and worker reasons read as plain sentences and keep the original text', () => {
  const cases = [
    [
      'Blocked on Peyton: The required Apple Development signed Keychain checks need Peyton’s native runner. This workspace produced a verified ad hoc check bundle.',
      /can’t do the next step itself: The required Apple Development signed Keychain checks need Peyton’s native runner\./
    ],
    [
      'Blocked on Peyton: app-owned verification failed. Inspect its saved report; unchanged checks will not retry automatically.',
      /own checks failed.*won’t help until the code or the ticket changes/
    ],
    ['Peyton restarted. Review the ticket and resume explicitly.', /restarted before this ticket’s turn/],
    [planChangedReason, /settings changed after it was queued/],
    ['Project autopilot stopped. Start it again to continue.', /Start autopilot again/],
    ['Peyton’s decision review needs approval before work can continue.', /suggests a change.*Approve or reject/],
    ['Answer the ticket’s questions, then resume explicitly.', /has questions for you/],
    ['Run cancelled. Inspect the output before resuming.', /cancelled before it finished/],
    ['Run failed or interrupted. Inspect the output before resuming.', /hit the time limit/],
    ['The next phase is manual. Complete it and resume explicitly.', /yours to do by hand/],
    ['The ticket or project is in Trash. Restore it and resume explicitly.', /in Trash/],
    ['Paused by you.', /You paused this ticket/],
    [
      'Peyton could not run its own checks for this ticket: Enable persistent read/write access for test outputs in this project folder.',
      /tried to run its own checks for this ticket but couldn’t: Enable persistent read\/write access/
    ]
  ];
  for (const [raw, expected] of cases) {
    const reason = plainReason(raw);
    assert.match(reason.text, expected, raw);
    assert.equal(reason.raw, raw);
    assert.doesNotMatch(reason.text, /resume explicitly/, raw);
  }
  assert.match(plainReason('Something new went wrong.').text, /^Peyton stopped this ticket\. It said: Something new/);
  assert.deepEqual(plainReason(''), { owner: 'you', text: '', raw: '' });
});

const ticket = (id, patch = {}) => ({
  id,
  title: id,
  workspace: 'work',
  projectId: 'p',
  status: 'ready',
  priority: 'medium',
  condition: '',
  questions: [],
  dependencies: [],
  baseline: { at: 'x' },
  requirements: 'r',
  acceptance: 'a',
  phases: [{ id: `${id}-build`, name: 'Build', status: 'pending', assignment: { provider: 'codex' } }],
  ...patch
});

test('a paused ticket shows the plain reason, with the exact words kept as detail', () => {
  const a = ticket('a');
  const raw = 'Peyton restarted. Review the ticket and resume explicitly.';
  const summary = ticketStatusSummary(a, {
    runs: [],
    tickets: [a],
    queue: [{ ticketId: 'a', status: 'paused', reason: raw }]
  });
  assert.equal(summary.owner, 'You');
  assert.match(summary.next, /restarted before this ticket’s turn/);
  assert.equal(summary.detail, raw);
});

test('unblockedBy follows dependents transitively and ignores accepted tickets', () => {
  const tickets = [
    ticket('a'),
    ticket('b', { dependencies: ['a'] }),
    ticket('c', { dependencies: ['b'] }),
    ticket('d', { dependencies: ['a'], status: 'done' }),
    ticket('e')
  ];
  assert.deepEqual(unblockedBy(tickets[0], tickets).sort(), ['b', 'c']);
  assert.deepEqual(unblockedBy(tickets[4], tickets), []);
});

test('the to-do list holds only owner steps, most unblocking first', () => {
  const tickets = [
    ticket('leaf', { status: 'review', phases: [{ id: 'l', name: 'Build', status: 'completed' }] }),
    ticket('root', { status: 'review', phases: [{ id: 'r', name: 'Build', status: 'completed' }] }),
    ticket('child', { dependencies: ['root'] }),
    ticket('grandchild', { dependencies: ['child'] }),
    ticket('question', { questions: [{ id: 'q', question: 'Which?', answer: '' }], condition: 'needs_input' }),
    ticket('queued'),
    ticket('fresh'),
    ticket('other-space', { workspace: 'personal', status: 'review', phases: [] })
  ];
  const data = { tickets, runs: [], queue: [{ ticketId: 'queued', status: 'queued' }], projects: [] };
  const rows = todoList(data, { workspace: 'work' });
  assert.deepEqual(
    rows.map(row => row.ticket.id),
    ['root', 'leaf', 'question']
  );
  assert.deepEqual(rows[0].step.unblocks.sort(), ['child', 'grandchild']);
  assert.equal(rows[0].step.status, 'Ready for your review');
  assert.equal(nextStep(tickets[2], data).owner, 'ticket');
  assert.equal(nextStep(tickets[2], data).status, 'Waiting on another ticket');
  assert.equal(nextStep(tickets[5], data).owner, 'peyton');
  assert.equal(nextStep(tickets[6], data).status, 'Not started');
  assert.equal(nextStep(tickets[6], data).needsYou, false);
  assert.equal(todoList(data, { workspace: 'work', projectId: 'elsewhere' }).length, 0);
});

test('Peyton ownership does not imply a running worker', () => {
  const blocked = ticket('blocked', {
    condition: 'blocked',
    executionBlocker: { reason: 'Native capability unavailable.', nextAction: 'Retain the evidence.' }
  });
  const queued = ticket('queued');
  const pending = ticket('assessment', { decisionReviews: [{ status: 'pending' }] });
  const data = {
    tickets: [blocked, queued, pending],
    runs: [],
    queue: [
      { ticketId: blocked.id, status: 'paused' },
      { ticketId: queued.id, status: 'queued' }
    ]
  };
  assert.equal(nextStep(blocked, data).status, 'Blocked on Peyton');
  assert.equal(nextStep(blocked, data).needsYou, false);
  assert.match(nextStep(blocked, data).detail, /Native capability unavailable/);
  assert.match(nextStep(blocked, data).detail, /Retain the evidence/);
  assert.equal(nextStep(queued, data).status, 'Queued for Peyton');
  assert.equal(nextStep(pending, data).status, 'Queued for Peyton');
  assert.equal(nextStep(queued, { ...data, queueSettings: { paused: true } }).status, 'Paused');
  const active = {
    ...data,
    runs: [
      {
        id: 'active',
        ticketId: blocked.id,
        status: 'running',
        type: 'verification',
        phaseName: 'Checks',
        provider: 'local'
      }
    ]
  };
  assert.equal(nextStep(blocked, active).status, 'Peyton is working');
  assert.equal(
    nextStep(blocked, { ...data, active: true }).status,
    'Blocked on Peyton',
    'another ticket running cannot make this one active'
  );
});

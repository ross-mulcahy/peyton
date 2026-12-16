import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistory, historyRows } from '../public/history.js';
import { updatesView } from '../public/activity-views.js';
import { delivery } from '../public/delivery.js';
import { todoList } from '../public/next-step.js';
import { createViewState } from '../public/view-state.js';

const project = { id: 'p', workspace: 'work', name: '<Project>' };
const base = {
  id: 'one',
  title: '<Ticket>',
  workspace: 'work',
  projectId: 'p',
  revision: 1,
  questions: [],
  status: 'ready',
  requirements: 'Task',
  acceptance: 'Works',
  phases: [{ id: 'p1', name: 'Build', status: 'pending' }]
};
test('history limits mounted records and filters within a Space, newest first', () => {
  const runs = Array.from({ length: 312 }, (_, i) => ({
    id: String(i),
    projectId: 'p',
    ticketId: 'one',
    startedAt: new Date(i * 1000).toISOString(),
    status: i === 0 ? 'failed' : 'succeeded'
  }));
  const data = {
    projects: [project, { id: 'other', workspace: 'personal' }],
    tickets: [base],
    runs: [...runs, { projectId: 'other', status: 'private' }]
  };
  const state = { data, workspace: 'work' };
  const list = historyRows(data, 'work');
  assert.equal(list.rows.length, 312);
  assert.equal(list.rows[0].id, '311');
  assert.ok(!list.statuses.includes('private'));
  assert.deepEqual(historyRows(data, 'work', { project: 'p', ticket: 'one', status: 'failed' }).rows, [runs[0]]);
  assert.equal(historyRows(data, 'work', { project: 'other' }).rows.length, 0);
  const markup = String(
    createHistory({ state, date: v => v, providerName: () => '', providerIssue: () => false }).view()
  );
  assert.equal(markup.match(/data-action="run"/g).length, 40);
  assert.match(markup, /more-runs/);
  assert.match(markup, /&lt;Ticket&gt;/);
  assert.doesNotMatch(markup, /private|<Project>/);
});
test('updates mount a single batch with unread entries first and group repeated tickets', () => {
  const updates = Array.from({ length: 419 }, (_, i) => ({
    id: String(i),
    title: 'Item ' + i,
    ticketId: 'one',
    createdAt: new Date(i * 1000).toISOString(),
    readAt: i ? 'read' : null
  }));
  let calls = 0;
  const markup = String(
    updatesView({
      updates,
      fileAllow() {
        calls++;
        return '';
      }
    })
  );
  assert.equal(calls, 20);
  assert.ok(markup.indexOf('Item 0<') < markup.indexOf('Item 418<'));
  assert.match(markup, /19 more for this ticket/);
  assert.doesNotMatch(markup, /Item 23</);
  assert.equal(String(updatesView({ updates, limit: 420 })).match(/data-action="open-update"/g).length, 419);
});
test('manual holds stay out of decision counts without hiding actual questions or technical issues', () => {
  const tickets = [
    base,
    { ...base, id: 'ask', questions: [{ id: 'q', question: 'Which?' }] },
    { ...base, id: 'failed' },
    { ...base, id: 'review', status: 'review', phases: [{ name: 'Build', status: 'completed' }] },
    { ...base, id: 'paid' }
  ];
  const queue = tickets.slice(0, 3).map(t => ({
    ticketId: t.id,
    status: 'paused',
    manualPause: t.id !== 'failed',
    waitingOn: t.id === 'failed' ? 'failure' : 'owner',
    reason: t.id === 'failed' ? 'Run cancelled. Inspect the output before resuming.' : 'Paused by you.'
  }));
  queue.push({ ticketId: 'paid', status: 'awaiting_approval' });
  const data = { projects: [project], tickets, queue, runs: [] };
  const brief = delivery(data, 'work', '');
  assert.deepEqual(
    brief.decisions.map(row => row.ticket.id),
    ['ask', 'paid']
  );
  assert.equal(brief.progress[0].needs, 2);
  assert.equal(brief.reviews.length, 1);
  const rows = todoList(data);
  assert.ok(!rows.some(row => row.ticket.id === 'one'));
  assert.equal(rows.find(row => row.ticket.id === 'failed')?.kind, 'Technical issues');
  assert.ok(queue[0].manualPause);
});
test('drafts stay with one ticket revision and clear after a successful save', () => {
  let input;
  const ui = createViewState(new EventTarget(), { querySelectorAll: () => [input] });
  const open = (ticket, id = 'review-feedback') => {
    input = Object.assign(new EventTarget(), { form: new EventTarget(), value: '', defaultValue: '', id });
    ui.bindTicket(ticket);
    return input;
  };
  for (const id of ['answer-q', 'review-feedback']) {
    const field = open(base, id);
    field.value = 'unfinished';
    field.dispatchEvent(new Event('input'));
    for (const change of [{ revision: 2 }, { id: 'other' }, { projectId: 'b' }, { workspace: 'personal' }])
      assert.equal(open({ ...base, ...change }, id).value, '');
    const restored = open(base, id);
    assert.equal(restored.value, 'unfinished');
    restored.form.dispatchEvent(new Event('saved'));
    assert.equal(open(base, id).value, '');
  }
});

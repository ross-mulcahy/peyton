import { assessment, resolveAssessment } from './decision-helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { freshUpdates, deliverDesktopUpdates, createAutomationUI } from '../public/automation.js';
const result = {
  outcome: 'completed',
  summary: 'Saved and verified the requested document.',
  deliverables: ['A reviewable document.'],
  questions: []
};
async function fixture(t, worker = async () => result, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-automation-'));
  const options = {
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: args => (args.run.type === 'decision' ? assessment() : worker(args)),
      deepseek: args => (args.run.type === 'decision' ? assessment() : worker(args))
    },
    ...extra
  };
  const app = createApp(options);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(url + '/api/state')).json()).csrf;
  async function request(path, body, method = 'POST') {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  }
  const state = async () => (await request('/api/state', undefined, 'GET')).data;
  const until = async predicate => {
    for (let i = 0; i < 250; i++) {
      const s = await state();
      if (predicate(s)) return s;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error('Expected queue condition did not arrive');
  };
  const project = (
    await request('/api/projects', {
      name: 'Automation test',
      workspace: 'personal',
      brief: 'Keep test data isolated.'
    })
  ).data;
  const ticket = async (input = {}) =>
    (
      await request('/api/tickets', {
        projectId: project.id,
        title: 'A simple document',
        requirements: 'Produce text.',
        acceptance: 'The text is verified.',
        ...input
      })
    ).data;
  const paidSetup = async target => {
    await request('/api/connections/deepseek', { apiKey: 'fake-test-only', model: 'test-paid' });
    await request('/api/billing/rates', { rates: [{ model: 'test-paid', inputUsd: 1, outputUsd: 1 }] });
    if (target) await request(`/api/tickets/${target.id}/budget`, { budgetUsd: 1 });
  };
  const approve = async key => {
    const quote = (await request(`/api/queue/${key}/estimate`, {})).data;
    return request(`/api/queue/${key}/approve`, {
      approvePaid: true,
      maxUsd: quote.reservationUsd,
      quoteKey: quote.quoteKey,
      expectedUpdatedAt: quote.expectedUpdatedAt
    });
  };
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { app, dir, options, request, state, until, project, ticket, paidSetup, approve };
}

test('serial queue respects global pause, one-phase mode, continuation and final human review', async t => {
  let concurrent = 0,
    maximum = 0;
  const f = await fixture(t, async () => {
    maximum = Math.max(maximum, ++concurrent);
    await new Promise(r => setTimeout(r, 10));
    concurrent--;
    return result;
  });
  await f.request('/api/queue/settings', { paused: true });
  const first = await f.ticket(),
    second = await f.ticket({ title: 'Second document' });
  const one = (await f.request('/api/queue', { ticketId: first.id, mode: 'one' })).data;
  const continuous = (await f.request('/api/queue', { ticketId: second.id, mode: 'continue' })).data;
  assert.equal((await f.state()).runs.length, 0);
  assert.equal((await f.request('/api/queue', { ticketId: first.id })).status, 409);
  await f.request('/api/queue/settings', { paused: false });
  const s = await f.until(s => s.queue.find(j => j.id === continuous.id)?.status === 'completed');
  assert.equal(maximum, 1);
  assert.equal(s.queue.find(j => j.id === one.id).status, 'paused');
  assert.equal(s.tickets.find(t => t.id === second.id).status, 'review');
  assert.equal(s.runs.length, 3);
  assert.equal(s.tickets.find(t => t.id === second.id).reviews.length, 0);
});
test('normal ticket Start action queues Build then Verify automatically and retains per-phase assignments', async t => {
  const calls = [];
  const f = await fixture(t, async ({ run }) => {
    calls.push({ phase: run.phaseName, model: run.model, effort: run.effort, edits: run.allowEdits });
    return result;
  });
  const ticket = await f.ticket({
    provider: 'codex',
    phases: [
      { name: 'Build', assignment: { provider: 'codex', model: 'saved-build', effort: 'high' } },
      { name: 'Verify', assignment: { provider: 'codex', model: 'saved-verify', effort: 'low' } }
    ]
  });
  let opened = '';
  const ui = createAutomationUI({
    api: async (path, body) => {
      const response = await f.request(path, body);
      assert.equal(response.status, 200, JSON.stringify(response.data));
      return response.data;
    },
    refresh: async () => {},
    ticketDialog: id => (opened = id),
    notify: () => {}
  });
  assert.equal(
    await ui.handleSubmit(
      { id: 'execute-form' },
      { provider: 'codex', model: 'reviewed-build', effort: 'medium', accessMode: 'read-only' },
      { key: ticket.id }
    ),
    true
  );
  const state = await f.until(s => s.queue[0]?.status === 'completed');
  assert.equal(opened, ticket.id);
  assert.equal(state.queue[0].mode, 'continue');
  assert.equal(state.tickets[0].status, 'review');
  assert.deepEqual(calls, [
    { phase: 'Build', model: 'reviewed-build', effort: 'medium', edits: false },
    { phase: 'Verify', model: 'saved-verify', effort: 'low', edits: false }
  ]);
});
test('normal paid ticket Start enters queue approval without bypassing spending controls', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return result;
  });
  const ticket = await f.ticket({ provider: 'deepseek', phases: ['Build', 'Verify'] });
  await f.paidSetup(ticket);
  const ui = createAutomationUI({
    api: async (path, body) => {
      const r = await f.request(path, body);
      assert.equal(r.status, 200);
      return r.data;
    },
    refresh: async () => {},
    ticketDialog: () => {},
    notify: () => {}
  });
  await ui.handleSubmit(
    { id: 'execute-form' },
    { provider: 'deepseek', model: 'test-paid', mode: 'continue' },
    { key: ticket.id }
  );
  await f.until(s => s.queue[0]?.status === 'awaiting_approval');
  assert.equal(calls, 0);
});

test('questions and manual phases pause continuation until an explicit resume', async t => {
  let calls = 0;
  const f = await fixture(t, async () =>
    ++calls === 1
      ? { outcome: 'needs_input', summary: 'Need a format.', deliverables: [], questions: ['Which format?'] }
      : result
  );
  const ticket = await f.ticket({
    phases: [
      { name: 'Draft', assignment: { provider: 'codex' } },
      { name: 'Inspect', assignment: { provider: 'manual' } }
    ]
  });
  const job = (await f.request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  let s = await f.until(s => s.queue[0]?.status === 'paused');
  const question = s.tickets[0].questions[0];
  await f.request(`/api/tickets/${ticket.id}/questions/${question.id}`, { answer: 'Markdown' });
  await resolveAssessment(f, ticket.id);
  assert.equal((await f.state()).queue[0].status, 'paused');
  await f.request(`/api/queue/${job.id}/resume`, {});
  s = await f.until(s => s.queue[0]?.status === 'paused' && s.runs.filter(run => run.type === 'execute').length === 2);
  assert.match(s.queue[0].reason, /manual/);
  await f.request(`/api/tickets/${ticket.id}/phases/${ticket.phases[1].id}/complete`, {
    evidence: 'Inspected the text.'
  });
  await f.request(`/api/queue/${job.id}/resume`, {});
  s = await f.until(s => s.queue[0]?.status === 'completed');
  assert.equal(calls, 2);
  assert.equal(s.tickets[0].status, 'review');
  assert.ok(s.notifications.some(n => n.title === 'Your answer is needed'));
  assert.ok(s.notifications.some(n => n.title === 'Deliverables ready for review'));
});

test('dependency blocking, changed context and workspace permission changes are rechecked before dispatch', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return result;
  });
  const before = await f.ticket({ phases: ['Confirm'] });
  const after = await f.ticket({ dependencies: [before.id], phases: ['Draft'] });
  const job = (await f.request('/api/queue', { ticketId: after.id, mode: 'continue' })).data;
  await f.until(s => s.queue[0]?.status === 'blocked');
  await f.request(`/api/tickets/${before.id}/phases/${before.phases[0].id}/complete`, { evidence: 'Confirmed' });
  const prerequisite = (await f.state()).tickets.find(t => t.id === before.id);
  await f.request('/api/provider-policies', { work: [], personal: [] });
  await f.request(`/api/tickets/${before.id}/review`, {
    decision: 'accept',
    revision: prerequisite.revision,
    expectedUpdatedAt: prerequisite.updatedAt
  });
  let s = await f.until(s => s.queue[0]?.status === 'paused');
  assert.match(s.queue[0].reason, /not allowed/);
  assert.equal(calls, 0);
  await f.request('/api/provider-policies', { work: [], personal: ['codex'] });
  await f.request('/api/queue/settings', { paused: true });
  await f.request(`/api/queue/${job.id}/resume`, {});
  await f.request(
    `/api/projects/${f.project.id}`,
    { name: 'Changed context', brief: 'A different instruction' },
    'PATCH'
  );
  await f.request('/api/queue/settings', { paused: false });
  s = await f.until(s => s.queue[0]?.status === 'paused');
  assert.match(s.queue[0].reason, /context changed/);
  assert.equal(calls, 0);
});

test('every paid phase requires a fresh approval, consumes usage and never switches provider silently', async t => {
  const providers = [];
  const f = await fixture(t, async ({ run, onEvent }) => {
    providers.push(run.provider);
    onEvent({ type: 'usage', text: 'Usage', usage: { prompt_tokens: 100, completion_tokens: 500 } });
    return result;
  });
  const ticket = await f.ticket({
    phases: [
      { name: 'Draft', assignment: { provider: 'codex' } },
      { name: 'Review', assignment: { provider: 'deepseek', model: 'test-paid' } },
      { name: 'Verify', assignment: { provider: 'deepseek', model: 'test-paid' } }
    ]
  });
  await f.paidSetup(ticket);
  const job = (await f.request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  await f.until(s => s.queue[0]?.status === 'awaiting_approval');
  assert.deepEqual(providers, ['codex']);
  assert.equal((await f.approve(job.id)).status, 200);
  await f.until(s => s.queue[0]?.status === 'awaiting_approval' && s.runs.length === 2);
  assert.deepEqual(providers, ['codex', 'deepseek']);
  assert.equal((await f.approve(job.id)).status, 200);
  const s = await f.until(s => s.queue[0]?.status === 'completed');
  assert.deepEqual(providers, ['codex', 'deepseek', 'deepseek']);
  assert.equal(s.spending[ticket.id].spentUsd, 0.0012);
  assert.equal(s.spending[ticket.id].inputTokens, 300);
  assert.equal(s.spending[ticket.id].outputTokens, 1500);
  assert.ok(s.runs.filter(r => r.provider === 'deepseek').every(r => r.billing.approvedAt && !r.billing.uncertain));
});

test('zero budget, missing approval, expired rates and stale quotes prevent paid dispatch', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return result;
  });
  const ticket = await f.ticket({ provider: 'deepseek' });
  await f.paidSetup();
  const input = { type: 'execute', ticketId: ticket.id };
  let quote = (await f.request('/api/runs/quote', input)).data;
  assert.equal(quote.affordable, false);
  assert.equal(
    (
      await f.request('/api/runs', {
        ...input,
        approvePaid: true,
        approvedMaxUsd: quote.reservationUsd,
        quoteKey: quote.quoteKey
      })
    ).status,
    409
  );
  await f.request(`/api/tickets/${ticket.id}/budget`, { budgetUsd: 1 });
  quote = (await f.request('/api/runs/quote', input)).data;
  assert.equal((await f.request('/api/runs', input)).status, 409);
  await f.request(`/api/tickets/${ticket.id}`, { requirements: 'A changed request.' }, 'PATCH');
  assert.equal(
    (
      await f.request('/api/runs', {
        ...input,
        approvePaid: true,
        approvedMaxUsd: quote.reservationUsd,
        quoteKey: quote.quoteKey
      })
    ).status,
    409
  );
  const rates = f.app.store.get('local_settings', 'billing');
  rates.rates[0].confirmedAt = '2000-01-01T00:00:00Z';
  f.app.store.put('local_settings', rates);
  assert.equal((await f.request('/api/runs/quote', input)).status, 409);
  assert.equal(calls, 0);
});

test('failed paid calls retain reservations, pause the queue and emit durable unread updates', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    throw Error('Provider unavailable');
  });
  const ticket = await f.ticket({ provider: 'deepseek' });
  await f.paidSetup(ticket);
  const job = (await f.request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  await f.until(s => s.queue[0]?.status === 'awaiting_approval');
  await f.approve(job.id);
  let s = await f.until(s => s.queue[0]?.status === 'paused');
  assert.equal(calls, 1);
  assert.equal(s.spending[ticket.id].uncertainRuns, 1);
  assert.ok(s.spending[ticket.id].spentUsd > 0);
  assert.equal((await f.request(`/api/tickets/${ticket.id}/budget`, { budgetUsd: 0 })).status, 400);
  const stopped = s.notifications.find(n => n.title === 'Work stopped');
  assert.equal(stopped.readAt, null);
  await f.request('/api/notifications/read', { ids: [stopped.id] });
  s = await f.state();
  assert.ok(s.notifications.find(n => n.id === stopped.id).readAt);
  assert.equal(freshUpdates(s.notifications, new Set(s.notifications.map(n => n.id))).length, 0);
  assert.equal(freshUpdates([stopped], new Set()).length, 1);
});

test('pause and cancellation during pending authentication cannot launch a worker', async t => {
  let delay = false,
    release,
    calls = 0;
  const wait = new Promise(resolve => {
    release = resolve;
  });
  t.after(() => release());
  const f = await fixture(
    t,
    async () => {
      calls++;
      return result;
    },
    {
      checkCodex: async () => {
        if (delay) await wait;
        return { available: true };
      }
    }
  );
  const ticket = await f.ticket();
  delay = true;
  const job = (await f.request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  await f.request(`/api/queue/${job.id}/cancel`, {});
  release();
  await f.until(s => s.queue[0]?.status === 'cancelled');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 0);
  assert.equal((await f.state()).runs.length, 0);
});

test('backups preserve budgets, queue history and notifications but revoke queued approvals on restore', async t => {
  const f = await fixture(t);
  const ticket = await f.ticket({ provider: 'deepseek' });
  await f.paidSetup(ticket);
  const job = (await f.request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  await f.until(s => s.queue[0]?.status === 'awaiting_approval');
  const saved = (await f.request('/api/backups', {})).data;
  const backup = (await f.request(`/api/backups/${saved.id}/download`, undefined, 'GET')).data;
  assert.equal(backup.data.tickets[0].budgetUsd, 1);
  assert.equal(backup.data.queue[0].id, job.id);
  assert.ok(backup.data.notifications.length > 0);
  assert.ok(!JSON.stringify(backup).includes('fake-test-only'));
  const preview = (await f.request('/api/backups/preview', { backup })).data;
  assert.equal((await f.request('/api/backups/restore', { token: preview.token, confirm: true })).status, 200);
  const s = await f.state();
  assert.equal(s.queue[0].status, 'paused');
  assert.equal(s.queue[0].approval, null);
  assert.equal(s.runs.length, 0);
});

test('removing a running entry cancels it and lets another queued task proceed', async t => {
  const f = await fixture(t, ({ run, signal }) =>
    run.context.ticket.title === 'Hold'
      ? new Promise((resolve, reject) =>
          signal.addEventListener('abort', () => reject(Error('Cancelled')), { once: true })
        )
      : result
  );
  const held = await f.ticket({ title: 'Hold', phases: ['Draft'] }),
    next = await f.ticket({ title: 'Next', phases: ['Draft'] });
  const first = (await f.request('/api/queue', { ticketId: held.id, mode: 'continue' })).data;
  await f.until(s => s.queue[0]?.status === 'running');
  const second = (await f.request('/api/queue', { ticketId: next.id, mode: 'continue' })).data;
  await f.request(`/api/queue/${first.id}/cancel`, {});
  const s = await f.until(s => s.queue.find(j => j.id === second.id)?.status === 'completed');
  assert.equal(s.queue.find(j => j.id === first.id).status, 'cancelled');
  assert.equal(s.runs.find(run => run.ticketId === held.id).status, 'cancelled');
  assert.equal(s.tickets.find(t => t.id === held.id).phases[0].status, 'pending');
});

test('server restart keeps never-started work in line, pauses running work and clears approvals', async t => {
  const f = await fixture(t);
  await f.request('/api/queue/settings', { paused: true });
  const ticket = await f.ticket(),
    other = await f.ticket({ title: 'Was running' });
  const job = (await f.request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  const running = (await f.request('/api/queue', { ticketId: other.id, mode: 'continue' })).data;
  f.app.store.put('queue', { ...f.app.store.get('queue', job.id), approval: { usd: 0.01 } });
  f.app.store.put('queue', { ...f.app.store.get('queue', running.id), status: 'running', activeRunId: 'gone' });
  const { createStore } = await import('../lib/store.mjs');
  const disk = createStore(f.dir);
  assert.equal(disk.get('queue', job.id).status, 'queued');
  assert.equal(disk.get('queue', job.id).approval, null);
  assert.doesNotMatch(disk.get('queue', job.id).reason ?? '', /restarted/);
  assert.equal(disk.get('queue', running.id).status, 'paused');
  assert.match(disk.get('queue', running.id).reason, /restarted/);
  disk.close();
  assert.equal((await f.state()).runs.length, 0);
});

test('desktop alerts require explicit opt-in and permission, keep ticket contents private, and tolerate unsupported delivery', () => {
  const messages = [],
    opened = [];
  class Desktop {
    static permission = 'granted';
    constructor(title, options) {
      messages.push({ title, options });
      this.close = () => {};
      this.options = options;
    }
  }
  const updates = [
    { id: 'one', workspace: 'work', kind: 'attention', title: 'Private project', message: 'Sensitive ticket details' }
  ];
  assert.equal(deliverDesktopUpdates(updates, { enabled: false, NotificationImpl: Desktop }), 0);
  Desktop.permission = 'denied';
  assert.equal(deliverDesktopUpdates(updates, { enabled: true, NotificationImpl: Desktop }), 0);
  Desktop.permission = 'granted';
  assert.equal(
    deliverDesktopUpdates(updates, { enabled: true, NotificationImpl: Desktop, onOpen: key => opened.push(key) }),
    1
  );
  assert.ok(!JSON.stringify(messages).includes('Private project'));
  assert.ok(!JSON.stringify(messages).includes('Sensitive ticket'));
  assert.equal(messages[0].options.tag, 'one');
  assert.equal(deliverDesktopUpdates(updates, { enabled: true, NotificationImpl: null }), 0);
  class Unsupported {
    static permission = 'granted';
    constructor() {
      throw Error('Unsupported mobile browser');
    }
  }
  assert.equal(deliverDesktopUpdates(updates, { enabled: true, NotificationImpl: Unsupported }), 0);
});

test('paid scoping has its own budget and explicit request approval without creating tickets automatically', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return {
      summary: 'A plan',
      tickets: [
        {
          title: 'Draft a checklist',
          requirements: 'Five items',
          acceptance: 'Five verified items',
          phases: ['Draft', 'Verify']
        }
      ]
    };
  });
  await f.paidSetup();
  const input = {
    type: 'scope',
    projectId: f.project.id,
    provider: 'deepseek',
    brief: 'A packing checklist',
    paidLimitUsd: 1
  };
  const quote = (await f.request('/api/runs/quote', input)).data;
  assert.equal((await f.request('/api/runs', input)).status, 409);
  assert.equal(
    (
      await f.request('/api/runs', {
        ...input,
        approvePaid: true,
        approvedMaxUsd: quote.reservationUsd,
        quoteKey: quote.quoteKey
      })
    ).status,
    200
  );
  const s = await f.until(s => s.runs[0]?.status === 'succeeded');
  assert.equal(calls, 1);
  assert.equal(s.tickets.length, 0);
  assert.ok(s.runs[0].billing.uncertain);
});

test('acceptance settles a leftover paused queue even while global dispatch is paused', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return result;
  });
  await f.request('/api/queue/settings', { paused: true });
  const ticket = await f.ticket({ provider: 'codex', phases: ['Build'] });
  const job = (await f.request('/api/queue', { ticketId: ticket.id })).data;
  await f.request(`/api/tickets/${ticket.id}/phases/${ticket.phases[0].id}/complete`, {
    evidence: 'Saved completion evidence'
  });
  const current = f.app.store.get('tickets', ticket.id);
  f.app.store.put('queue', {
    ...f.app.store.get('queue', job.id),
    status: 'paused',
    reason: 'Waiting for real Gmail confirmation'
  });
  const accepted = await f.request(`/api/tickets/${ticket.id}/review`, {
    decision: 'accept',
    revision: current.revision,
    expectedUpdatedAt: current.updatedAt
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  await f.until(s => s.queue.find(j => j.id === job.id).status === 'completed');
  const final = f.app.store.get('queue', job.id);
  assert.match(final.reason, /Ticket accepted/);
  assert.equal(final.completion.previousStatus, 'paused');
  assert.equal(final.completion.previousReason, 'Waiting for real Gmail confirmation');
  assert.equal(calls, 0);
  assert.equal(f.app.store.get('tickets', ticket.id).status, 'done');
  assert.deepEqual(final.runIds, job.runIds);
});
test('queue reconciliation preserves pending live checks and decision reviews', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return result;
  });
  await f.request('/api/queue/settings', { paused: true });
  const ticket = await f.ticket({ provider: 'codex', phases: ['Verify'] });
  const job = (await f.request('/api/queue', { ticketId: ticket.id })).data;
  await f.request(`/api/queue/${job.id}/pause`, {});
  const current = f.app.store.get('tickets', ticket.id);
  current.status = 'review';
  current.phases[0].status = 'completed';
  current.liveConfirmation = { status: 'awaiting_confirmation' };
  f.app.store.put('tickets', current);
  await f.request('/api/queue/settings', { paused: true });
  assert.equal(f.app.store.get('queue', job.id).status, 'paused');
  current.liveConfirmation.status = 'confirmed';
  current.decisionReviews = [{ status: 'pending' }];
  f.app.store.put('tickets', current);
  await f.request('/api/queue/settings', { paused: true });
  assert.equal(f.app.store.get('queue', job.id).status, 'paused');
  assert.equal(calls, 0);
});

import { assessment, resolveAssessment } from './decision-helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createApp } from '../server.mjs';
import { createStore, id, now } from '../lib/store.mjs';
import { validateResult, buildPrompt, normalizeModels, parseBundledCatalog } from '../lib/workers.mjs';
import { providerIssue } from '../public/run-status.js';

const completed = {
  outcome: 'completed',
  summary: 'A completed test phase with supporting evidence.',
  deliverables: ['A concrete text deliverable.'],
  questions: []
};
const testModels = [
  { model: 'model-a', name: 'Model A', isDefault: true, defaultEffort: 'low', efforts: ['low', 'high'] },
  { model: 'model-b', name: 'Model B', isDefault: false, defaultEffort: 'high', efforts: ['low', 'high'] }
];
async function fixture(t, worker = async () => completed, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-test-'));
  const app = createApp({
    dataDir: directory,
    checkCodex: async () => ({ available: true, message: 'Test adapter' }),
    getModels: async () => testModels,
    workers: {
      codex: args => (args.run.type === 'decision' ? assessment() : worker(args)),
      deepseek: args => (args.run.type === 'decision' ? assessment() : worker(args))
    },
    ...overrides
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const state = await (await fetch(`${origin}/api/state`)).json();
  const request = async (path, body, method = 'POST', headers = {}) => {
    const response = await fetch(origin + path, {
      method,
      headers:
        body === undefined ? headers : { 'Content-Type': 'application/json', 'X-Peyton-Token': state.csrf, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  };
  const project = (
    await request('/api/projects', { name: 'Test project', workspace: 'work', brief: 'Only use this project context.' })
  ).data;
  const ticket = async (overrides = {}) =>
    (
      await request('/api/tickets', {
        projectId: project.id,
        title: 'Test task',
        requirements: 'Produce a document.',
        acceptance: 'A reviewed document exists.',
        ...overrides
      })
    ).data;
  const wait = async runId => {
    for (let i = 0; i < 200; i++) {
      const { data } = await request('/api/state', undefined, 'GET');
      const run = data.runs.find(r => r.id === runId);
      if (run?.status !== 'running') return { run, state: data };
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Test worker did not finish.');
  };
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { app, request, ticket, project, wait, origin, directory };
}

test('phase execution, human acceptance, persistence, and locked requirements after first execution', async t => {
  const f = await fixture(t);
  const ticket = await f.ticket();
  const early = await f.request(`/api/tickets/${ticket.id}`, { status: 'done' }, 'PATCH');
  assert.equal(early.status, 400);
  for (const phase of ticket.phases) {
    const started = await f.request('/api/runs', { type: 'execute', ticketId: ticket.id });
    assert.equal(started.status, 200);
    assert.equal(started.data.phaseId, phase.id);
    assert.equal(started.data.allowEdits, false);
    const finished = await f.wait(started.data.id);
    assert.equal(finished.run.status, 'succeeded');
    assert.equal(finished.state.tickets[0].phases.find(p => p.id === phase.id).status, 'completed');
  }
  assert.equal(f.app.store.get('tickets', ticket.id).status, 'review');
  const current = f.app.store.get('tickets', ticket.id);
  assert.equal(
    (
      await f.request(`/api/tickets/${ticket.id}/review`, {
        decision: 'accept',
        revision: current.revision,
        expectedUpdatedAt: current.updatedAt
      })
    ).data.status,
    'done'
  );
  const secondConnection = createStore(f.directory);
  assert.equal(secondConnection.get('tickets', ticket.id).status, 'done');
  secondConnection.close();
  const updated = await f.request(
    `/api/tickets/${ticket.id}`,
    { requirements: 'Produce a different document.' },
    'PATCH'
  );
  assert.equal(updated.status, 409);
  assert.equal(f.app.store.get('tickets', ticket.id).revision, 1);
  assert.equal(f.app.store.get('tickets', ticket.id).baseline.requirements, ticket.requirements);
  assert.equal(f.app.store.all('runs').length, 2);
});

test('questions stay in ticket, block reruns, and answers reach the next worker', async t => {
  const prompts = [];
  const f = await fixture(t, async ({ prompt }) => {
    prompts.push(prompt);
    return prompts.length === 1 ? { ...completed, outcome: 'needs_input', questions: ['Which audience?'] } : completed;
  });
  const ticket = await f.ticket({ phases: ['Draft'] });
  const first = await f.request('/api/runs', { type: 'execute', ticketId: ticket.id });
  const finished = await f.wait(first.data.id);
  const question = finished.state.tickets[0].questions[0];
  assert.equal(finished.state.tickets[0].condition, 'needs_input');
  assert.equal(finished.state.tickets[0].phases[0].status, 'pending');
  assert.equal((await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).status, 400);
  await f.request(`/api/tickets/${ticket.id}/questions/${question.id}`, { answer: 'First-time users.' });
  await resolveAssessment(f, ticket.id);
  const second = await f.request('/api/runs', { type: 'execute', ticketId: ticket.id });
  await f.wait(second.data.id);
  assert.ok(prompts[1].includes('First-time users.'));
});

test('scoping produces editable drafts, imports atomically and only once', async t => {
  const f = await fixture(t, async () => ({
    summary: 'A focused plan.',
    tickets: [
      { title: 'Draft task', requirements: 'Original scope', acceptance: 'Observable result', phases: ['Draft'] }
    ]
  }));
  const run = (await f.request('/api/runs', { type: 'scope', projectId: f.project.id, brief: 'Plan an outcome.' }))
    .data;
  await f.wait(run.id);
  assert.equal(f.app.store.all('tickets').length, 0);
  const invalid = await f.request(`/api/runs/${run.id}/import`, { tickets: [{ title: 'Bad', phases: [] }] });
  assert.equal(invalid.status, 400);
  assert.equal(f.app.store.all('tickets').length, 0);
  const edits = [
    { title: 'Edited draft', requirements: 'Refined scope', acceptance: 'A clear result', phases: ['Draft', 'Review'] }
  ];
  const imported = await f.request(`/api/runs/${run.id}/import`, { tickets: edits });
  assert.equal(imported.status, 200);
  assert.equal(imported.data.tickets[0].title, 'Edited draft');
  assert.equal(imported.data.tickets[0].status, 'inbox');
  assert.equal((await f.request(`/api/runs/${run.id}/import`, { tickets: edits })).status, 409);
  assert.equal(f.app.store.all('tickets').length, 1);
});

test('concurrent starts are serialized, running specifications are locked, cancellation is recorded', async t => {
  const f = await fixture(
    t,
    ({ signal }) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new Error('Cancelled'));
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      })
  );
  const ticket = await f.ticket();
  const starts = await Promise.all([
    f.request('/api/runs', { type: 'execute', ticketId: ticket.id }),
    f.request('/api/runs', { type: 'execute', ticketId: ticket.id })
  ]);
  assert.deepEqual(starts.map(r => r.status).sort(), [200, 409]);
  const run = starts.find(r => r.status === 200).data;
  assert.equal(
    (await f.request(`/api/tickets/${ticket.id}`, { requirements: 'Changed mid-run' }, 'PATCH')).status,
    409
  );
  assert.equal((await f.request(`/api/runs/${run.id}/cancel`, {})).status, 200);
  const finished = await f.wait(run.id);
  assert.equal(finished.run.status, 'cancelled');
  assert.equal(finished.state.tickets[0].condition, 'cancelled');
  assert.ok(finished.state.tickets[0].phases.every(p => p.status === 'pending'));
});

test('CSRF, cross-origin requests, hostile hosts, traversal, and invalid data are rejected', async t => {
  const f = await fixture(t);
  assert.equal(
    (await f.request('/api/projects', { name: 'Bad', workspace: 'work' }, 'POST', { 'X-Peyton-Token': 'wrong' }))
      .status,
    403
  );
  assert.equal((await f.request('/api/state', undefined, 'GET', { Origin: 'https://other.example' })).status, 403);
  const hostileStatus = await new Promise((resolve, reject) => {
    http
      .get(`${f.origin}/api/state`, { headers: { Host: 'attacker.example' } }, response => {
        response.resume();
        resolve(response.statusCode);
      })
      .on('error', reject);
  });
  assert.equal(hostileStatus, 403);
  assert.equal((await f.request('/api/projects', { name: '', workspace: 'work' })).status, 400);
  assert.equal((await f.request('/api/projects', { name: 'Test', workspace: 'other' })).status, 400);
  assert.equal((await fetch(f.origin + '/data/peyton.sqlite')).status, 404);
  assert.equal((await fetch(f.origin + '/%2e%2e/.env')).status, 404);
  const privateProject = (
    await f.request('/api/projects', { name: 'Personal', workspace: 'personal', brief: 'PRIVATE PERSONAL CONTEXT' })
  ).data;
  const workTicket = await f.ticket();
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: workTicket.id })).data;
  await f.wait(run.id);
  assert.ok(!JSON.stringify(f.app.store.get('runs', run.id).context).includes(privateProject.brief));
});

test('invalid worker output fails without completing a phase after one corrected attempt', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return { outcome: 'completed', summary: 'Claimed complete' };
  });
  const ticket = await f.ticket();
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  const result = await f.wait(run.id);
  assert.equal(result.run.status, 'failed');
  assert.equal(result.state.tickets[0].phases[0].status, 'pending');
  assert.equal(calls, 2);
});

test('restart marks unfinished runs interrupted without retrying', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-recovery-'));
  try {
    const first = createStore(directory);
    const project = { id: id(), name: 'Recovery', workspace: 'work' };
    first.put('projects', project);
    const ticket = first.newTicket(project, { title: 'Recovery task' });
    first.put('tickets', { ...ticket, status: 'in_progress' });
    const run = { id: id(), ticketId: ticket.id, status: 'running', startedAt: now() };
    first.put('runs', run);
    first.close();
    const reopened = createStore(directory);
    assert.equal(reopened.get('runs', run.id).status, 'interrupted');
    assert.equal(reopened.get('tickets', ticket.id).condition, 'interrupted');
    reopened.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('structured outputs and read-only handoff constraints are explicit', () => {
  assert.equal(validateResult({ ...completed, outcome: 'needs_input', questions: [] }, 'execute').outcome, 'blocked');
  assert.throws(() => validateResult({ ...completed, outcome: 'unknown' }, 'execute'));
  const prompt = buildPrompt({
    type: 'scope',
    project: { name: 'One project', brief: 'Context' },
    brief: 'Scope it',
    allowEdits: false
  });
  assert.match(prompt, /This phase is read-only\. Create or modify no files/);
  assert.match(prompt, /PLAN ONLY: draft the plan and tickets; implementation starts later/);
  assert.match(prompt, /Work alone in this session with the permissions you already have/);
});

test('a second server cannot recover or modify a live server’s running records', async t => {
  const f = await fixture(t);
  const ticket = await f.ticket();
  const run = { id: id(), ticketId: ticket.id, status: 'running', startedAt: now() };
  f.app.store.put('runs', run);
  assert.throws(() => createApp({ dataDir: f.directory }), /already running/);
  assert.equal(f.app.store.get('runs', run.id).status, 'running');
  f.app.store.put('runs', { ...run, status: 'interrupted' });
});

test('a provider issue preserves the active attempt until cancelled; model retry is explicit and validated', async t => {
  let calls = 0;
  const f = await fixture(t, ({ signal, onEvent }) => {
    calls++;
    if (calls > 1) return Promise.resolve(completed);
    onEvent({ type: 'error', text: 'Selected model is at capacity. Please try a different model.' });
    return new Promise((resolve, reject) =>
      signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
    );
  });
  const ticket = await f.ticket({ phases: ['Draft'] });
  const first = (
    await f.request('/api/runs', { type: 'execute', ticketId: ticket.id, model: 'model-a', effort: 'low' })
  ).data;
  await new Promise(resolve => setTimeout(resolve, 10));
  const source = f.app.store.get('runs', first.id);
  assert.equal(source.status, 'running');
  assert.equal(providerIssue(source).capacity, true);
  const catalog = await f.request('/api/models', undefined, 'GET');
  assert.deepEqual(catalog.data.models, testModels);
  assert.equal(calls, 1, 'Loading models must not execute a task');
  const retry = { type: 'execute', ticketId: ticket.id, model: 'model-b', effort: 'high', retryOf: first.id };
  assert.equal((await f.request('/api/runs', retry)).status, 409);
  await f.request(`/api/runs/${first.id}/cancel`, {});
  await f.wait(first.id);
  assert.equal(calls, 1, 'Cancellation must not automatically retry');
  assert.equal((await f.request('/api/runs', { ...retry, model: 'unknown' })).status, 400);
  assert.equal((await f.request('/api/runs', { ...retry, model: 'model-a' })).status, 400);
  assert.equal((await f.request('/api/runs', { ...retry, effort: 'max' })).status, 400);
  const second = await f.request('/api/runs', retry);
  assert.equal(second.status, 200);
  assert.equal(second.data.retryOf, first.id);
  assert.equal(second.data.model, 'model-b');
  assert.equal(second.data.allowEdits, false, 'A new attempt does not inherit edit permission');
  const finished = await f.wait(second.data.id);
  assert.equal(finished.run.status, 'succeeded');
  assert.equal(f.app.store.get('runs', first.id).status, 'cancelled');
  assert.equal(calls, 2);
});

test('model retry rejects an edited ticket and never changes the original task or provider', async t => {
  const f = await fixture(t, async () => {
    throw new Error('Provider failed');
  });
  const ticket = await f.ticket();
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  await f.wait(run.id);
  const retry = { type: 'execute', ticketId: ticket.id, retryOf: run.id, model: 'model-b', effort: 'low' };
  const other = await f.ticket({ title: 'Different task' });
  assert.equal((await f.request('/api/runs', { ...retry, ticketId: other.id })).status, 400);
  assert.equal((await f.request('/api/runs', { ...retry, provider: 'deepseek' })).status, 400);
  assert.equal(
    (await f.request(`/api/tickets/${ticket.id}`, { requirements: 'New requirements' }, 'PATCH')).status,
    409
  );
  // An approved new revision also invalidates a retry of the original revision.
  f.app.store.put('tickets', { ...f.app.store.get('tickets', ticket.id), revision: 2 });
  assert.equal((await f.request('/api/runs', retry)).status, 409);
});

test('provider alerts distinguish capacity and connection errors, and clear after real progress', () => {
  const error = { type: 'error', text: 'Reconnecting... Selected model is at capacity.', at: now() };
  assert.equal(providerIssue({ status: 'running', events: [error] }).capacity, true);
  assert.equal(providerIssue({ status: 'cancelled', events: [error] }).capacity, true);
  assert.equal(providerIssue({ status: 'succeeded', events: [error] }), null);
  assert.equal(
    providerIssue({ status: 'running', events: [error, { type: 'agent_message', text: 'Working again' }] }),
    null
  );
  assert.equal(providerIssue({ status: 'running', events: [{ ...error, text: 'Connection lost' }] }).capacity, false);
  assert.equal(providerIssue({ status: 'running', events: [] }), null);
});

test('live command and plan events persist for polling and reloads, including long event histories', async t => {
  let release;
  const waiting = new Promise(resolve => {
    release = resolve;
  });
  t.after(() => release());
  const f = await fixture(t, async ({ onEvent }) => {
    onEvent({ type: 'todo_list', items: [{ text: 'Check the document', completed: false }] });
    for (let i = 0; i < 151; i++) onEvent({ type: 'agent_message', text: `Public update ${i}` });
    onEvent({ type: 'command_execution', itemId: 'check-1', status: 'in_progress', text: 'node --test' });
    await waiting;
    onEvent({ type: 'command_execution', itemId: 'check-1', status: 'completed', exitCode: 0, text: 'node --test' });
    return completed;
  });
  const ticket = await f.ticket();
  const started = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  let live;
  for (let i = 0; i < 100; i++) {
    live = (await f.request('/api/state', undefined, 'GET')).data.runs.find(r => r.id === started.id);
    if (live.events.at(-1)?.itemId === 'check-1') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(live.status, 'running');
  assert.equal(live.events.length, 150);
  assert.equal(live.events.at(-1).status, 'in_progress');
  const disk = createStore(f.directory);
  assert.deepEqual(disk.get('runs', started.id).plan, [{ text: 'Check the document', completed: false }]);
  disk.close();
  assert.equal((await fetch(f.origin + '/progress.js')).status, 200);
  release();
  const finished = await f.wait(started.id);
  assert.equal(finished.run.events.at(-1).exitCode, 0);
  assert.equal(finished.run.status, 'succeeded');
});

test('model catalog uses reported model and effort values, excluding hidden or incompatible entries', () => {
  const models = normalizeModels([
    {
      model: 'visible',
      displayName: 'Visible',
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'unknown' }]
    },
    { model: 'hidden', hidden: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    { model: 'no-efforts' },
    null
  ]);
  assert.equal(models.length, 1);
  assert.equal(models[0].model, 'visible');
  assert.deepEqual(models[0].efforts, ['high']);
});

test('workspace policies independently enforce assignments, scoping, execution, and spoofed workspace requests', async t => {
  const dispatched = [];
  const f = await fixture(t, async ({ run }) => {
    dispatched.push(run.provider);
    return completed;
  });
  await f.request('/api/connections/deepseek', { apiKey: 'fake-key-for-test-only' });
  const policies = { work: ['codex'], personal: ['deepseek'] };
  assert.equal((await f.request('/api/provider-policies', policies)).status, 200);
  assert.deepEqual((await f.request('/api/state', undefined, 'GET')).data.providerPolicies, policies);
  const personal = (await f.request('/api/projects', { name: 'Personal', workspace: 'personal' })).data;
  assert.equal(
    (await f.request('/api/tickets', { projectId: f.project.id, title: 'Forbidden', provider: 'deepseek' })).status,
    403
  );
  assert.equal(
    (await f.request('/api/tickets', { projectId: personal.id, title: 'Forbidden', provider: 'codex' })).status,
    403
  );
  const workTicket = await f.ticket();
  const personalTicket = (
    await f.request('/api/tickets', {
      projectId: personal.id,
      title: 'Personal task',
      requirements: 'Write text',
      acceptance: 'Text produced',
      provider: 'deepseek'
    })
  ).data;
  assert.equal(
    (
      await f.request('/api/runs', {
        type: 'scope',
        projectId: f.project.id,
        provider: 'deepseek',
        workspace: 'personal',
        brief: 'Scope it'
      })
    ).status,
    403
  );
  assert.equal(
    (await f.request('/api/runs', { type: 'scope', projectId: personal.id, provider: 'codex', brief: 'Scope it' }))
      .status,
    403
  );
  assert.equal(
    (
      await f.request('/api/runs', {
        type: 'execute',
        ticketId: workTicket.id,
        provider: 'deepseek',
        workspace: 'personal'
      })
    ).status,
    403
  );
  assert.equal(
    (
      await f.request('/api/runs', {
        type: 'execute',
        ticketId: personalTicket.id,
        provider: 'codex',
        workspace: 'work'
      })
    ).status,
    403
  );
  assert.equal(dispatched.length, 0);
  await f.request('/api/billing/rates', { rates: [{ model: 'deepseek-flash', inputUsd: 1, outputUsd: 1 }] });
  await f.request(`/api/tickets/${personalTicket.id}/budget`, { budgetUsd: 1 });
  for (const ticket of [workTicket, personalTicket]) {
    const input = { type: 'execute', ticketId: ticket.id };
    if (ticket.provider === 'deepseek') {
      const quote = (await f.request('/api/runs/quote', input)).data;
      Object.assign(input, { approvePaid: true, approvedMaxUsd: quote.reservationUsd, quoteKey: quote.quoteKey });
    }
    const run = await f.request('/api/runs', input);
    assert.equal(run.status, 200);
    await f.wait(run.data.id);
  }
  assert.deepEqual(dispatched, ['codex', 'deepseek']);
  const reopened = createStore(f.directory);
  assert.deepEqual(reopened.get('workspace_policies', 'work').providers, ['codex']);
  assert.deepEqual(reopened.get('workspace_policies', 'personal').providers, ['deepseek']);
  reopened.close();
});

test('manual-only workspaces still support ticket capture, editing, manual phases, and backups', async t => {
  const f = await fixture(t);
  const old = await f.ticket();
  await f.request('/api/provider-policies', { work: [], personal: [] });
  const manual = await f.ticket({ title: 'Manual work' });
  assert.equal(manual.provider, null);
  assert.equal((await f.request(`/api/tickets/${old.id}`, { title: 'Still editable' }, 'PATCH')).status, 200);
  assert.equal((await f.request(`/api/tickets/${manual.id}`, { provider: 'codex' }, 'PATCH')).status, 403);
  assert.equal((await f.request('/api/runs', { type: 'execute', ticketId: old.id })).status, 403);
  assert.equal((await f.request('/api/runs', { type: 'scope', projectId: f.project.id, brief: 'Try it' })).status, 403);
  assert.equal(
    (
      await f.request(`/api/tickets/${manual.id}/phases/${manual.phases[0].id}/complete`, {
        evidence: 'Completed by the user'
      })
    ).status,
    200
  );
  const saved = await f.request('/api/backups', {});
  assert.equal(saved.status, 200);
  const backup = (await f.request(`/api/backups/${saved.data.id}/download`, undefined, 'GET')).data;
  const preview = await f.request('/api/backups/preview', { backup });
  assert.equal(preview.status, 200);
  assert.equal((await f.request('/api/backups/restore', { token: preview.data.token, confirm: true })).status, 200);
  assert.deepEqual((await f.request('/api/state', undefined, 'GET')).data.providerPolicies, { work: [], personal: [] });
});

test('a provider disabled after a previous attempt cannot be used for a model retry', async t => {
  const f = await fixture(t, async () => {
    throw new Error('Capacity error');
  });
  const ticket = await f.ticket();
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  await f.wait(run.id);
  await f.request('/api/provider-policies', { work: ['deepseek'], personal: ['codex'] });
  assert.equal(
    (
      await f.request('/api/runs', {
        type: 'execute',
        ticketId: ticket.id,
        retryOf: run.id,
        model: 'model-b',
        effort: 'low'
      })
    ).status,
    403
  );
});

test('provider policy updates reject malformed settings atomically and require active runs to finish', async t => {
  const f = await fixture(
    t,
    ({ signal }) =>
      new Promise((resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
      )
  );
  assert.equal((await f.request('/api/provider-policies', { work: [], personal: ['unknown'] })).status, 400);
  assert.deepEqual(f.app.store.get('workspace_policies', 'work').providers, ['codex', 'deepseek']);
  assert.equal((await f.request('/api/provider-policies', { work: ['codex', 'codex'], personal: [] })).status, 400);
  const ticket = await f.ticket();
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  assert.equal((await f.request('/api/provider-policies', { work: [], personal: [] })).status, 409);
  await f.request(`/api/runs/${run.id}/cancel`, {});
  await f.wait(run.id);
  assert.equal((await f.request('/api/provider-policies', { work: [], personal: [] })).status, 200);
});

test('dispatch rechecks workspace permission after pending authentication completes', async t => {
  let gateEnabled = false,
    release,
    entered,
    calls = 0;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const authenticating = new Promise(resolve => {
    entered = resolve;
  });
  const f = await fixture(
    t,
    async () => {
      calls++;
      return completed;
    },
    {
      checkCodex: async () => {
        if (gateEnabled) {
          entered();
          await gate;
        }
        return { available: true };
      }
    }
  );
  const ticket = await f.ticket();
  gateEnabled = true;
  const pending = f.request('/api/runs', { type: 'execute', ticketId: ticket.id });
  await authenticating;
  assert.equal((await f.request('/api/provider-policies', { work: [], personal: [] })).status, 200);
  release();
  assert.equal((await pending).status, 403);
  assert.equal(calls, 0);
  assert.equal(f.app.store.all('runs').length, 0);
});

test('ChatGPT picker uses a valid installed catalog instead of custom local-provider entries', () => {
  const official = {
    models: [{ slug: 'gpt-test', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }] }]
  };
  assert.deepEqual(parseBundledCatalog(JSON.stringify(official)), official);
  for (const raw of ['{', '{}', '{"models":[]}', '{"models":[{"model":"hf.co/custom"}]}'])
    assert.throws(() => parseBundledCatalog(raw), /bundled model catalog/);
});

test('OpenRouter is opt-in per Space, and its build work needs a checked key with a spending limit', async t => {
  const seen = [];
  let key = { limit: null, limit_remaining: null };
  const f = await fixture(t, async () => completed, {
    connectionOptions: {
      env: {},
      fetchImpl: async () => new Response(JSON.stringify({ data: key }), { status: 200 })
    },
    workers: {
      codex: async () => completed,
      deepseek: async () => completed,
      openrouter: async args => {
        seen.push({ model: args.run.model, apiKey: args.credentials?.apiKey, billing: args.run.billing });
        return completed;
      }
    }
  });
  assert.deepEqual((await f.request('/api/state', undefined, 'GET')).data.providerPolicies.work, ['codex', 'deepseek']);
  assert.equal(
    (await f.request('/api/tickets', { projectId: f.project.id, title: 'Not allowed yet', provider: 'openrouter' }))
      .status,
    403
  );
  assert.equal(
    (await f.request('/api/provider-policies', { work: ['codex', 'openrouter'], personal: [] })).status,
    200
  );
  assert.equal(
    (await f.request('/api/connections/openrouter', { apiKey: 'or-test-key', model: 'vendor/model-1' })).status,
    200
  );
  const ticket = await f.ticket({ provider: 'openrouter' });
  await f.request('/api/billing/rates', { rates: [{ model: 'vendor/model-1', inputUsd: 0.1, outputUsd: 0.4 }] });
  await f.request(`/api/tickets/${ticket.id}/budget`, { budgetUsd: 2 });
  const input = { type: 'execute', ticketId: ticket.id };
  const quote = (await f.request('/api/runs/quote', input)).data;
  assert.equal(quote.agentic, true);
  Object.assign(input, { approvePaid: true, approvedMaxUsd: quote.reservationUsd, quoteKey: quote.quoteKey });
  const unchecked = await f.request('/api/runs', input);
  assert.equal(unchecked.status, 409);
  assert.match(unchecked.data.error, /spending limit/);
  await f.request('/api/connections/openrouter/check', {});
  assert.equal((await f.request('/api/runs', input)).status, 409, 'a key without a limit is refused');
  key = { limit: 10, limit_remaining: 9 };
  await f.request('/api/connections/openrouter/check', {});
  const run = await f.request('/api/runs', input);
  assert.equal(run.status, 200);
  await f.wait(run.data.id);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].model, 'vendor/model-1');
  assert.equal(seen[0].apiKey, 'or-test-key');
  assert.equal(seen[0].billing.agentic, true);
  const state = (await f.request('/api/state', undefined, 'GET')).data;
  assert.ok(!JSON.stringify(state).includes('or-test-key'));
  assert.equal(state.connections.openrouter.lastCheck.limitUsd, 10);
});

test('Claude connects without generation, stays opt-in, then uses the real adapter with bounded billing', async t => {
  const apiKey = 'synthetic-claude-credential';
  const model = 'claude-workshop-1';
  const metadata = [],
    messages = [];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('http://127.0.0.1:')) return original(url, opts);
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(opts.headers['x-api-key'], apiKey);
    const body = JSON.parse(opts.body);
    assert.equal(body.model, model);
    assert.equal(body.tools, undefined);
    assert.ok(!opts.body.includes(apiKey));
    messages.push(body);
    const answer = messages.length === 1 ? completed : { answer: 'Check the initial draft.', links: [] };
    return Response.json({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify(answer) }],
      usage: { input_tokens: 100, cache_read_input_tokens: 10, output_tokens: 20 }
    });
  };
  const f = await fixture(t, undefined, {
    workers: undefined,
    checkCodex: async () => ({ available: false }),
    connectionOptions: {
      env: {},
      fetchImpl: async (url, opts) => {
        metadata.push(url);
        assert.equal(opts.method, 'GET');
        assert.equal(opts.body, undefined);
        assert.equal(opts.headers['x-api-key'], apiKey);
        assert.equal(opts.redirect, 'error');
        const record = { type: 'model', id: model, display_name: 'Claude Workshop' };
        return Response.json(url.includes('?') ? { data: [record] } : record);
      }
    }
  });
  const path = '/api/connections/anthropic';
  const snapshot = async () => (await f.request('/api/state', undefined, 'GET')).data;
  assert.equal((await snapshot()).connections.anthropic.enabled, false);
  assert.deepEqual((await f.request(path + '/models', { apiKey })).data.models, [
    { id: model, name: 'Claude Workshop' }
  ]);
  assert.equal((await snapshot()).connections.anthropic.configured, false);
  const saved = await f.request(path, { apiKey, model, enabled: true });
  assert.equal(saved.data.available, true);
  const checked = await f.request(path + '/check', {});
  assert.equal(checked.data.lastCheck.ok, true);
  assert.deepEqual(metadata, [
    'https://api.anthropic.com/v1/models?limit=1000',
    'https://api.anthropic.com/v1/models/' + model
  ]);
  const start = {
    type: 'scope',
    projectId: f.project.id,
    provider: 'anthropic',
    brief: 'Write the outline.',
    paidLimitUsd: 1
  };
  assert.equal((await f.request('/api/runs/quote', start)).status, 403);
  const policies = { work: ['anthropic'], personal: [] };
  assert.equal((await f.request('/api/provider-policies', policies)).status, 200);
  assert.equal((await f.request('/api/runs/quote', start)).status, 409);
  assert.equal((await f.request('/api/runs/quote', { ...start, model: 'vendor/other' })).status, 400);
  const ticket = await f.ticket({ provider: 'anthropic' });
  await f.request('/api/billing/rates', { rates: [{ model, inputUsd: 2, cacheInputUsd: 0.2, outputUsd: 10 }] });
  const refreshed = await f.request('/api/billing/rates/refresh', {});
  assert.ok(!refreshed.data.results.some(result => result.model === model));
  assert.equal(refreshed.data.rates.find(rate => rate.model === model).source, 'owner');
  await f.request('/api/tickets/' + ticket.id + '/budget', { budgetUsd: 1 });
  const input = { type: 'execute', ticketId: ticket.id };
  assert.equal((await f.request('/api/runs/quote', { ...input, allowEdits: true })).status, 400);
  const quote = (await f.request('/api/runs/quote', input)).data;
  assert.equal(quote.provider, 'anthropic');
  assert.equal(quote.affordable, true);
  assert.equal((await f.request('/api/runs', input)).status, 409);
  assert.equal(messages.length, 0);
  const { data: run, status } = await f.request('/api/runs', {
    ...input,
    approvePaid: true,
    quoteKey: quote.quoteKey,
    approvedMaxUsd: quote.reservationUsd
  });
  assert.equal(status, 200);
  const result = await f.wait(run.id);
  assert.equal(result.run.status, 'succeeded', result.run.error);
  assert.equal(result.run.allowEdits, false);
  assert.equal(result.run.billing.accountedUsd, 0.000402);
  assert.equal(result.run.billing.uncertain, false);
  const ask = () => f.request('/api/projects/' + f.project.id + '/chat', { question: 'Where to start?' });
  assert.equal((await ask()).status, 409, 'connecting alone must not select a paid reviewer');
  const review = chatMaxUsdPerProjectDay =>
    f.request('/api/review/settings', {
      workspace: f.project.workspace,
      provider: 'anthropic',
      enabled: true,
      deepseekMaxUsdPerTicket: 0.25,
      chatMaxUsdPerProjectDay
    });
  assert.equal((await review(0)).status, 200);
  assert.equal((await ask()).status, 409);
  assert.equal(messages.length, 1);
  await review(1);
  const reply = await ask();
  assert.equal(reply.status, 200);
  assert.equal(reply.data.turns.at(-1).provider, 'anthropic');
  assert.equal(reply.data.turns.at(-1).text, 'Check the initial draft.');
  assert.equal((await f.request(path, { removeKey: true })).data.configured, false);
  assert.equal((await ask()).status, 409);
  assert.equal(messages.length, 2);
  assert.ok(!JSON.stringify([saved, checked, result.state, await snapshot()]).includes(apiKey));
});

test('Work-only Claude decisions require a separate opt-in and share real ticket costs across retries', async t => {
  const calls = [];
  const model = 'claude-workshop-1';
  const apiKey = 'synthetic-only-work-key';
  const f = await fixture(t, undefined, {
    connectionOptions: { env: {} },
    workers: {
      anthropic: async ({ run, credentials, onEvent }) => {
        calls.push(run.type);
        assert.equal(credentials.apiKey, apiKey);
        assert.equal(run.model, model);
        assert.equal(run.allowEdits, false);
        assert.equal(run.billing.approval, 'automatic-review-allowance');
        onEvent({ type: 'usage', text: 'synthetic usage', usage: { input_tokens: 1000, output_tokens: 500 } });
        return assessment();
      },
      codex: async () => {
        calls.push('unexpected subscription');
        return assessment();
      }
    }
  });
  const post = async (path, body, status = 200) => {
    const reply = await f.request(path, body);
    assert.equal(reply.status, status, JSON.stringify(reply.data));
    return reply.data;
  };
  await post('/api/provider-policies', { work: ['anthropic'], personal: ['codex'] });
  await post('/api/connections/anthropic', { enabled: true, model, apiKey });
  await post('/api/billing/rates', { rates: [{ model, inputUsd: 1, outputUsd: 1 }] });
  const preferences = {
    workspace: 'work',
    provider: 'anthropic',
    enabled: true,
    deepseekMaxUsdPerTicket: 0.25,
    chatMaxUsdPerProjectDay: 0.05
  };
  const save = (extra, status = 200) => post('/api/review/settings', { ...preferences, ...extra }, status);
  await save({ allowPaidDecisions: true, workspace: 'personal' }, 403);
  await save({ allowPaidDecisions: true, workspace: undefined }, 400);
  await save({ allowPaidDecisions: true, deepseekMaxUsdPerTicket: 0 }, 400);
  await save({});
  const ticket = await f.ticket({ provider: 'anthropic' });
  const path = '/api/tickets/' + ticket.id;
  const wait = async (status, priorId = '') => {
    let review;
    for (let i = 0; i < 500; i++) {
      review = f.app.store.get('tickets', ticket.id).decisionReviews?.at(-1);
      if (review?.status === status && review.id !== priorId) return review;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(JSON.stringify(review));
  };
  await post(path + '/notes', { text: 'Keep the original title and check the wording.' });
  const initial = await wait('awaiting_provider');
  assert.match(initial.error, /automatic paid decisions/);
  const spoof = {
    type: 'decision',
    ticketId: ticket.id,
    decisionReviewId: initial.id,
    provider: 'anthropic',
    automaticDecisionReview: true,
    approval: 'automatic-review-allowance'
  };
  await post('/api/runs', spoof, 409);
  assert.deepEqual(calls, []);
  await save({ allowPaidDecisions: true });
  await post('/api/runs', spoof, 409);
  const retry = review => post(path + '/decision-reviews/' + review.id + '/retry', {});
  await retry(initial);
  const ready = await wait('ready');
  assert.deepEqual(calls, ['decision']);
  const paid = f.app.store.get('runs', ready.runId);
  assert.equal(paid.billing.accountedUsd, 0.0015);
  assert.equal(paid.billing.uncertain, false);
  const snapshot = (await f.request('/api/state', undefined, 'GET')).data;
  assert.equal(snapshot.reviewSettingsByWorkspace.work.allowPaidDecisions, true);
  assert.equal(snapshot.reviewSettingsByWorkspace.personal.allowPaidDecisions, false);
  assert.equal(snapshot.reviewSettingsByWorkspace.personal.provider, 'auto');
  assert.ok(!JSON.stringify(snapshot).includes(apiKey));
  await post('/api/provider-policies', { work: ['codex', 'anthropic'], personal: ['codex'] });
  await save({ allowPaidDecisions: true, deepseekMaxUsdPerTicket: 0.0015 });
  await retry(ready);
  const exhausted = await wait('awaiting_provider', initial.id);
  assert.match(exhausted.error, /allowance/);
  await save({ allowPaidDecisions: true });
  await post('/api/connections/anthropic', { removeKey: true });
  await retry(exhausted);
  const removed = await wait('awaiting_provider', exhausted.id);
  assert.match(removed.error, /connect/i);
  await post('/api/projects/' + f.project.id + '/chat', { question: 'Where to start?' }, 409);
  await post(path + '/guidance', {});
  for (let i = 0; i < 200 && f.app.store.get('tickets', ticket.id).guidance?.status !== 'unavailable'; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.app.store.get('tickets', ticket.id).guidance?.status, 'unavailable');
  assert.deepEqual(calls, ['decision']);
});

test('a reported delivery decision stays attached to the saved execution without granting access', async t => {
  const deliveryDecisions = [{ choice: 'Keep alerts local', reason: 'No external delivery was requested.' }];
  const f = await fixture(t, async () => ({ ...completed, deliveryDecisions }));
  const ticket = await f.ticket();
  const started = await f.request('/api/runs', { type: 'execute', ticketId: ticket.id });
  const { run } = await f.wait(started.data.id);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(run.result.deliveryDecisions, deliveryDecisions);
  assert.deepEqual(f.app.store.get('projects', f.project.id).permissions ?? [], []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { initializeWorkRoot } from '../lib/server/work-profile.mjs';
import { runAnthropic } from '../lib/anthropic.mjs';
import { automaticScope, projectSpending, reviewerForm } from '../public/space-spending.js';

const model = 'claude-workshop-1',
  provider = 'anthropic',
  workspace = 'work';
const usage = { input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100 };
const criteria = [{ id: 'AC1', status: 'met', evidence: 'Boundary condition passed.' }];
const completed = {
  outcome: 'completed',
  summary: 'Implemented the backup warning.',
  deliverables: ['Backup warning'],
  questions: []
};
const answer = value => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(value) }], usage });
async function fixture(t, onScope = () => {}, requestRepair = false, moduleExamples = undefined) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-funded-')));
  initializeWorkRoot(root);
  const path = join(root, 'projects', 'rackbook');
  await mkdir(path);
  const original = 'export const overdue = days => false;\n';
  await writeFile(join(path, 'recovery.mjs'), original);
  await writeFile(join(path, '.env'), 'EXAMPLE=synthetic-local-only');
  await writeFile(
    join(path, 'recovery.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
import {overdue} from './recovery.mjs';
test('overdue after seven days',()=>{assert.equal(overdue(7),false);assert.equal(overdue(8),true)});
`
  );
  const calls = [];
  const app = createApp({
    workRoot: root,
    connectionOptions: { fetchImpl: async () => Response.json({ type: 'model', id: model }) },
    workers: {
      anthropic: req =>
        runAnthropic(req, async (url, options) => {
          const body = JSON.parse(options.body);
          calls.push({ type: req.run.type, body });
          if (req.run.type === 'scope') {
            await onScope();
            return Response.json(
              answer({
                summary: 'Backups',
                ...(moduleExamples ? { moduleExamples } : {}),
                tickets: [
                  {
                    title: 'Age warning',
                    requirements: 'Implement the backup age warning.',
                    acceptance: 'Warn when older than seven days.',
                    phases: ['Build'],
                    provider: 'codex',
                    budgetUsd: 200
                  }
                ]
              })
            );
          }
          if (req.run.type === 'review' && requestRepair && calls.filter(c => c.type === 'review').length === 1)
            return Response.json(
              answer({
                verdict: 'changes_requested',
                summary: 'Reject non-finite days.',
                criteria: [{ id: 'AC1', status: 'not_met', evidence: 'Infinity is not a valid age.' }],
                findings: [
                  {
                    severity: 'major',
                    file: 'recovery.mjs',
                    line: 1,
                    breaks: 'AC1',
                    issue: 'Infinity produces a warning.',
                    fix: 'Require a finite number.'
                  }
                ]
              })
            );
          if (req.run.type === 'review')
            return Response.json(
              answer({ verdict: 'approve', summary: 'Confirmed the seven-day boundary.', criteria, findings: [] })
            );
          if (!body.tools) return Response.json(answer(completed));
          const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
          if (body.messages.length === 1)
            return Response.json({
              stop_reason: 'tool_use',
              usage,
              content: [
                tool(
                  'edit',
                  'replace_text',
                  calls.filter(c => c.type === 'scope').length > 1 ||
                    (requestRepair && calls.some(c => c.type === 'review'))
                    ? { path: 'recovery.mjs', old_text: 'days > 7', new_text: 'Number.isFinite(days) && days > 7' }
                    : { path: 'recovery.mjs', old_text: 'false', new_text: 'days > 7' }
                ),
                tool('test', 'run_tests', { runtime: 'node' })
              ]
            });
          return Response.json(
            answer({
              ...completed,
              evidence: {
                criteria,
                commandsRun: [{ command: 'node --test', exitCode: 0 }],
                filesChanged: ['recovery.mjs']
              }
            })
          );
        })
    }
  });
  t.after(async () => {
    await app.close();
    await rm(root, { force: true, recursive: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const authorization = 'Bearer ' + (await readFile(join(root, 'access-token'), 'utf8')).trim();
  const state = async () => (await fetch(base + '/api/state', { headers: { authorization } })).json();
  const token = (await state()).csrf;
  async function post(url, input, status = 200, method = 'POST') {
    const res = await fetch(base + url, {
      method,
      headers: { authorization, 'X-Peyton-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    });
    const result = await res.json();
    assert.equal(res.status, status, url + ' ' + JSON.stringify(result).slice(0, 200));
    return result;
  }
  const profile = await post('/api/adoption/inspect', { workspace, path });
  const project = await post('/api/adoption', { workspace, path, fingerprint: profile.fingerprint });
  await post('/api/connections/anthropic', { model, enabled: true, apiKey: 'synthetic-work-only-key' });
  const check = await post('/api/connections/anthropic/check', {});
  assert.equal(check.lastCheck.ok, true);
  await post('/api/billing/rates', { rates: [{ model, inputUsd: 2, outputUsd: 10 }] });
  await post('/api/review/settings', {
    workspace,
    provider,
    enabled: true,
    allowPaidDecisions: true,
    deepseekMaxUsdPerTicket: 1,
    chatMaxUsdPerProjectDay: 0
  });
  const grant = {
    workspace,
    provider,
    model,
    path,
    isolation: 'ticket',
    checkedAt: check.lastCheck.at,
    rateAt: (await state()).billingRates[0].confirmedAt,
    approve: true,
    maxUsd: 1.3,
    days: 2
  };
  const fund = (body, status = 200) => post('/api/projects/' + project.id + '/allowance', body, status);
  const ticket = () =>
    post('/api/tickets', {
      projectId: project.id,
      title: 'Warn on overdue backups',
      requirements: 'Implement the backup age warning.',
      acceptance: 'Warn when older than seven days.',
      provider,
      phases: ['Build']
    });
  const queue = async ticket => {
    const job = await post('/api/queue', { ticketId: ticket.id, provider, accessMode: 'read-write', mode: 'continue' });
    for (let i = 0; i < 600; i++) {
      const saved = app.store.get('queue', job.id);
      if (!['queued', 'running'].includes(saved.status)) return saved;
      await delay(20);
    }
    throw Error('Expected queue to settle');
  };
  return { state, app, post, project, grant, queue, ticket, fund, path, original, calls };
}

test('isolated adopted project executes, tests and reviews in a ticket copy under one grant, then stops at the limit', async t => {
  const f = await fixture(t);
  const grant = await f.fund(f.grant);
  const ticket = await f.ticket();
  const queued = await f.queue(ticket);
  assert.equal(queued.status, 'completed', queued.reason);
  const state = await f.state();
  const runs = state.runs.filter(r => r.ticketId === ticket.id);
  const build = runs.find(r => r.type === 'execute');
  assert.equal(build.billing.approval, 'project-execution');
  assert.equal(build.billing.executionGrant, grant.grantId);
  assert.equal(build.billing.accountedUsd, 0.006);
  assert.equal(runs.find(r => r.type === 'review')?.review.verdict, 'approve');
  const review = JSON.stringify(f.calls.find(c => c.type === 'review').body);
  assert.match(review, /diff · recovery\.mjs/);
  assert.ok(review.includes('-' + f.original.trim()));
  assert.ok(review.includes('+' + f.original.trim().replace('false', 'days > 7')));
  assert.deepEqual(
    f.calls.map(c => c.type),
    ['execute', 'execute', 'review']
  );
  assert.ok(!JSON.stringify(f.calls).includes('synthetic-local-only'));
  const work = state.tickets.find(t => t.id === ticket.id).workCopy;
  await assert.rejects(readFile(join(work.path, '.env')), { code: 'ENOENT' });
  assert.equal(await readFile(join(work.path, 'recovery.mjs'), 'utf8'), f.original.replace('false', 'days > 7'));
  assert.equal(await readFile(join(f.path, 'recovery.mjs'), 'utf8'), f.original);
  assert.equal(state.projectAllowances[f.project.id].spentUsd, 0.006);
  assert.match(String(projectSpending({ workspace, data: state })), /Revoke future spending/);
  assert.match(String(reviewerForm({ workspace, data: state })), /Work/);
  const next = await f.queue(await f.ticket());
  assert.equal(next.status, 'awaiting_approval', next.reason);
  assert.equal(f.calls.length, 3);
});

test('queued funding cannot be forged, transferred, renewed by stale UI or used after revocation', async t => {
  const f = await fixture(t);
  await f.fund({ ...f.grant, workspace: 'personal' }, 403);
  await f.fund({ ...f.grant, model: 'claude-other' }, 409);
  await f.fund({ ...f.grant, path: '/different' }, 409);
  await f.fund({ ...f.grant, approve: false }, 400);
  const saved = await f.fund(f.grant);
  await f.fund(f.grant, 409);
  const ticket = await f.ticket();
  const input = { ticketId: ticket.id, provider, accessMode: 'read-write', type: 'execute' };
  const quote = await f.post('/api/runs/quote', input);
  await f.post(
    '/api/runs',
    {
      ...input,
      approvePaid: true,
      executionGrant: saved.grantId,
      projectApproval: saved.grantId,
      approvedMaxUsd: 2,
      quoteKey: quote.quoteKey
    },
    409
  );
  await f.post('/api/queue/settings', { paused: true });
  const job = await f.post('/api/queue', { ...input, mode: 'continue' });
  await f.fund({ workspace, revoke: true, previous: saved.grantId });
  await f.post('/api/queue/settings', { paused: false });
  for (let i = 0; i < 100 && f.app.store.get('queue', job.id).status === 'queued'; i++) await delay(20);
  assert.equal(f.app.store.get('queue', job.id).status, 'awaiting_approval');
  assert.equal(f.calls.length, 0);
});

async function scopeInput(f) {
  const testProfile = {
    version: 1,
    commands: [{ name: 'Tests', kind: 'test', argv: ['node', '--test'], timeoutSeconds: 60 }]
  };
  const project = await f.post(
    '/api/projects/' + f.project.id,
    { name: 'Rackbook', path: f.path, autonomy: 'L3', isolation: 'ticket', folderAccess: 'read-write', testProfile },
    200,
    'PATCH'
  );
  const saved = await f.fund(f.grant);
  const input = {
    type: 'scope',
    projectId: project.id,
    brief: 'Show me overdue backups.',
    provider,
    model,
    paidLimitUsd: 1
  };
  assert.match(String(automaticScope({ workspace, data: await f.state() }, project)), /name="startAfterScope"/);
  const plan = { ...input, startAfterScope: saved.grantId };
  const quote = await f.post('/api/runs/quote', plan);
  const plain = await f.post('/api/runs/quote', input);
  assert.notEqual(plain.quoteKey, quote.quoteKey);
  const request = { ...plan, approvePaid: true, approvedMaxUsd: quote.reservationUsd, quoteKey: quote.quoteKey };
  await f.post('/api/runs', { ...request, quoteKey: plain.quoteKey }, 409);
  return request;
}
async function waitFor(get) {
  for (let i = 0; i < 600; i++) {
    const result = get();
    if (result) return result;
    await delay(25);
  }
  throw Error('Timed out waiting for the adopted plan');
}

test('approved adopted goal starts L3 without a second import and ignores model-supplied authority', async t => {
  const f = await fixture(t);
  const run = await f.post('/api/runs', await scopeInput(f));
  const job = await waitFor(() => f.app.store.all('queue').find(j => !['queued', 'running'].includes(j.status)));
  assert.equal(job.status, 'completed', job.reason);
  assert.deepEqual(f.app.store.get('runs', run.id).importedTicketIds, [job.ticketId]);
  const ticket = f.app.store.get('tickets', job.ticketId);
  assert.equal(ticket.provider, provider);
  assert.equal(ticket.budgetUsd, 0);
  assert.ok(ticket.verified);
  assert.equal(await readFile(join(f.path, 'recovery.mjs'), 'utf8'), f.original);
  assert.deepEqual(
    f.calls.map(c => c.type),
    ['scope', 'execute', 'execute', 'review']
  );
});
test('revocation while planning leaves drafts without creating or starting work', async t => {
  let request;
  const f = await fixture(t, () => f.fund({ workspace, previous: request.startAfterScope, revoke: true }));
  request = await scopeInput(f);
  const run = await f.post('/api/runs', request);
  const held = await waitFor(() => f.app.store.get('runs', run.id).planHold);
  assert.match(held, /allowance/);
  assert.equal(f.app.store.all('tickets').length, 0);
  assert.equal(f.app.store.all('queue').length, 0);
  assert.deepEqual(
    f.calls.map(c => c.type),
    ['scope']
  );
});
test('an explicit zero ticket budget takes precedence over project execution funding', async t => {
  const f = await fixture(t);
  await f.fund(f.grant);
  const ticket = await f.ticket();
  await f.post('/api/tickets/' + ticket.id + '/budget', { budgetUsd: 0 });
  assert.equal((await f.queue(ticket)).status, 'awaiting_approval');
  assert.equal(f.calls.length, 0);
});

test('renewal counts deleted execution charges and freezes unresolved costs', async t => {
  const f = await fixture(t);
  const saved = await f.fund(f.grant);
  const ticket = await f.ticket();
  assert.equal((await f.queue(ticket)).status, 'completed');
  const run = f.app.store.all('runs').find(r => r.type === 'execute');
  f.app.store.put('runs', { ...run, deletedAt: new Date().toISOString() });
  const renewed = await f.fund({ ...f.grant, previous: saved.grantId });
  assert.equal((await f.state()).projectAllowances[f.project.id].spentUsd, run.billing.accountedUsd);
  assert.equal((await f.queue(await f.ticket())).status, 'awaiting_approval');
  f.app.store.put('runs', { ...run, billing: { ...run.billing, uncertain: true } });
  await f.fund({ ...f.grant, maxUsd: 10, previous: renewed.grantId }, 409);
  assert.equal(f.calls.length, 3);
});

test('a later connection check cannot inherit a standing allowance', async t => {
  const f = await fixture(t);
  await f.fund(f.grant);
  await delay(5);
  const check = await f.post('/api/connections/anthropic/check', {});
  assert.notEqual(check.lastCheck.at, f.grant.checkedAt);
  const job = await f.queue(await f.ticket());
  assert.notEqual(job.status, 'completed');
  assert.equal(f.calls.length, 0);
});

test('a failed call stays reserved until the owner carries the full amount into a new allowance', async t => {
  const f = await fixture(t);
  const first = await f.fund(f.grant);
  const ticket = await f.ticket();
  await f.queue(ticket);
  const run = f.app.store.all('runs').find(r => r.type === 'execute');
  const billing = { ...run.billing, uncertain: true, accountedUsd: run.billing.reservationUsd };
  f.app.store.put('runs', { ...run, status: 'failed', billing });
  const get = async () => (await f.state()).projectAllowances[f.project.id];
  const pending = await get();
  assert.equal(pending.uncertain, true);
  assert.equal(pending.carry.usd, billing.reservationUsd);
  const next = { ...f.grant, previous: first.grantId, maxUsd: 12 };
  for (const carry of [undefined, 'stale']) await f.fund({ ...next, carry }, 409);
  await f.fund({ ...next, carry: pending.carry.digest, maxUsd: 0.01 }, 409);
  const renewed = await f.fund({ ...next, carry: pending.carry.digest });
  assert.notEqual(renewed.grantId, first.grantId);
  assert.equal((await get()).uncertain, false);
  assert.equal((await get()).spentUsd, pending.spentUsd);
  assert.equal(renewed.carriedReservations[0].runId, run.id);
  assert.equal(f.app.store.get('runs', run.id).billing.uncertain, true);
  assert.equal(f.calls.length, 3);
});

async function configureGoals(f) {
  const testProfile = {
    version: 1,
    commands: [{ name: 'Tests', kind: 'test', argv: ['node', '--test'], timeoutSeconds: 60 }]
  };
  const project = await f.post(
    '/api/projects/' + f.project.id,
    { name: 'Rackbook', path: f.path, autonomy: 'L3', isolation: 'ticket', folderAccess: 'read-write', testProfile },
    200,
    'PATCH'
  );
  const saved = await f.fund({ ...f.grant, maxUsd: 3, includeGoals: true });
  const request = {
    brief: 'Warn on overdue backups',
    workspace,
    provider,
    grantId: saved.grantId,
    approve: true,
    updatedAt: project.updatedAt
  };
  const send = (changes = {}, status = 200) =>
    f.post('/api/projects/' + project.id + '/objectives', { ...request, ...changes }, status);
  return { saved, send };
}

test('a follow-up goal waits, inherits verified work and shares the planning, execution and review ceiling', async t => {
  const f = await fixture(t);
  const { send } = await configureGoals(f);
  const a = await send();
  await send({}, 409);
  const b = await send({ brief: 'Exclude non-finite ages' });
  const get = obj => f.app.store.get('local_settings', obj.id);
  await waitFor(() => ['delivered', 'held'].includes(get(b).status) || get(a).status === 'held');
  assert.equal(get(a).status, 'delivered', get(a).reason);
  assert.equal(get(b).status, 'delivered', get(b).reason);
  const state = await f.state();
  const tickets = state.tickets;
  assert.equal(tickets.length, 2);
  assert.deepEqual(tickets[1].dependencies, [tickets[0].id]);
  assert.ok(tickets.every(t => t.verified));
  assert.equal(
    await readFile(join(tickets[1].workCopy.path, 'recovery.mjs'), 'utf8'),
    f.original.replace('false', 'Number.isFinite(days) && days > 7')
  );
  assert.equal(await readFile(join(f.path, 'recovery.mjs'), 'utf8'), f.original);
  assert.equal(state.projectAllowances[f.project.id].spentUsd, 0.024);
  assert.equal(state.objectives.length, 2);
  assert.deepEqual(
    f.calls.map(c => c.type),
    ['scope', 'execute', 'execute', 'review', 'scope', 'execute', 'execute', 'review']
  );
});
test('goals require specific authority, cancellation and revocation stop dispatch', async t => {
  const f = await fixture(t);
  const { send, saved } = await configureGoals(f);
  await f.post('/api/queue/settings', { paused: true });
  await send({ workspace: 'personal' }, 403);
  await send({ approve: false }, 409);
  await send({ grantId: 'wrong' }, 409);
  const a = await send();
  await send({ cancel: a.id });
  const b = await send({ brief: 'Retain records' });
  await f.fund({ workspace, revoke: true, previous: saved.grantId });
  await f.post('/api/queue/settings', { paused: false });
  await waitFor(() => f.app.store.get('local_settings', b.id).status === 'held');
  assert.equal(f.app.store.get('local_settings', a.id).status, 'cancelled');
  assert.equal(f.calls.length, 0);
});

test('repair after independent review includes existing checks in the fresh paid estimate', async t => {
  const f = await fixture(t, undefined, true);
  const { send } = await configureGoals(f);
  const row = await send();
  const job = await waitFor(() => f.app.store.all('queue').find(j => !['queued', 'running'].includes(j.status)));
  assert.equal(job.status, 'completed', job.reason);
  const ticket = f.app.store.get('tickets', job.ticketId);
  assert.equal(ticket.objectiveId, row.id);
  assert.ok(ticket.verified);
  assert.equal(
    await readFile(join(ticket.workCopy.path, 'recovery.mjs'), 'utf8'),
    f.original.replace('false', 'Number.isFinite(days) && days > 7')
  );
  assert.deepEqual(
    f.calls.map(c => c.type),
    ['scope', 'execute', 'execute', 'review', 'execute', 'execute', 'review']
  );
});

test('one private app request creates an isolated project, revocable allowance and goal atomically', async t => {
  const f = await fixture(t);
  await f.post('/api/queue/settings', { paused: true });
  const body = {
    ...f.grant,
    requestId: crypto.randomUUID(),
    autoRepair: true,
    name: 'Backup Health',
    brief: 'Show overdue backups',
    maxUsd: 3
  };
  const send = (patch = {}, status = 200) => f.post('/api/private-apps', { ...body, ...patch }, status);
  await send({ rateAt: 'stale' }, 409);
  await send({ requestId: [body.requestId] }, 409);
  await send({ manageProduct: true }, 409);
  await send({ weekly: true }, 409);
  assert.equal(f.app.store.all('projects').length, 1);
  assert.deepEqual((await f.state()).objectives, []);
  const p = await send();
  assert.notEqual(p.path, f.path);
  assert.equal(p.privateApp, true);
  assert.equal(p.workspace, workspace);
  assert.equal(p.autonomy, 'L3');
  assert.equal(p.isolation, 'ticket');
  assert.match(await readFile(join(p.path, 'README.md'), 'utf8'), /peyton\.browser\.json/);
  await send({}, 409);
  const state = await f.state();
  const { privateAppPanel } = await import('../public/private-app.js');
  assert.match(String(privateAppPanel({ data: state, workspace })), /private-ceiling/);
  assert.doesNotMatch(String(privateAppPanel({ data: state, workspace })), /private-improve/);
  const grant = state.projectAllowances[p.id];
  assert.ok(grant.includeGoals);
  assert.equal(grant.maxUsd, 3);
  assert.equal(state.objectives.length, 1);
  const [row] = state.objectives;
  assert.equal(row.grantId, grant.grantId);
  assert.equal(row.journey, 'generate');
  assert.equal(row.autoRepair, true);
  await f.post('/api/projects/' + p.id + '/allowance', { workspace, revoke: true, previous: grant.grantId });
  await f.post('/api/queue/settings', { paused: false });
  await waitFor(() => f.app.store.get('local_settings', row.id).status === 'held');
  assert.equal(f.calls.length, 0);
});

test('adopted calculation examples must be approved and pass independently before delivery', async t => {
  const examples = [7, 8].map(days => ({
    task: 'Check a backup aged ' + days + ' days.',
    module: 'recovery.mjs',
    exportName: 'overdue',
    args: JSON.stringify([days]),
    expected: JSON.stringify(days > 7),
    throws: ''
  }));
  const f = await fixture(t, undefined, false, examples);
  const { send } = await configureGoals(f);
  const row = await send({ brief: 'Fix the calculation in the exported function for the backup age limit.' });
  const read = () => f.app.store.get('local_settings', row.id);
  await waitFor(() => !['queued', 'planning'].includes(read().status));
  assert.equal(read().status, 'awaiting_examples');
  assert.deepEqual(read().moduleExamples, examples);
  assert.equal(f.calls.length, 1);
  const url = '/api/projects/' + row.projectId + '/objectives';
  await f.post(url, { workspace, approveExamples: row.id, proposal: read().proposal, approve: true });
  await waitFor(
    () => ['delivered', 'held'].includes(read().status) || f.app.store.all('queue').some(j => j.status === 'paused')
  );
  assert.equal(read().status, 'delivered', read().reason);
  for (const role of ['execute', 'review'])
    assert.match(JSON.stringify(f.calls.find(c => c.type === role).body), /Check a backup aged 7 days/);
});

test('a prohibited billing direction holds planning for clarification before creating any tickets', async t => {
  const examples = [1, 2].map(days => ({
    task: 'Price ' + days + ' days of electricity.',
    module: 'recovery.mjs',
    exportName: 'estimate',
    args: JSON.stringify([{ watts: 100, hours: 10, days, centsPerKwh: 25 }]),
    expected: JSON.stringify({ kWh: days, euros: days / 4 }),
    throws: ''
  }));
  const f = await fixture(t, undefined, false, examples);
  const { send } = await configureGoals(f);
  const row = await send({ brief: 'Fix electricity estimates. Never round the bill up.' });
  const read = () => f.app.store.get('local_settings', row.id);
  await waitFor(() => !['queued', 'planning'].includes(read().status));
  assert.equal(read().status, 'held');
  assert.match(read().reason, /Which rounding rule/);
  assert.equal(read().proposal, undefined);
  assert.equal(f.app.store.all('tickets').length, 0);
  assert.deepEqual(
    f.calls.map(c => c.type),
    ['scope']
  );
});

test('queued goals cannot lose an earlier set of independent calculation examples', async t => {
  const f = await fixture(t);
  const { send } = await configureGoals(f);
  await f.post('/api/queue/settings', { paused: true });
  const first = await send({ brief: 'Fix estimates for part of an hour.' });
  assert.equal(first.modulePlan, true);
  const next = await send({ brief: 'Explain the result.' });
  assert.equal(next.modulePlan, true);
  assert.equal(next.requireExamples, true);
});

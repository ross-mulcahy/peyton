import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { phaseRecommendation } from '../lib/recommendations.mjs';
import { createApp } from '../server.mjs';
const models = [
  { model: 'account-default', isDefault: true, efforts: ['low', 'medium', 'high'] },
  { model: 'chosen-model', efforts: ['low', 'high'] }
];
const fixture = patch => ({
  ticket: {
    id: 'ticket',
    title: 'Produce output',
    requirements: 'A focused result',
    acceptance: 'Inspected output',
    revision: 1,
    questions: []
  },
  project: { path: '' },
  phase: { id: 'phase', name: 'Research', status: 'pending', assignment: {} },
  providers: ['codex', 'deepseek'],
  connections: { codex: { available: true }, deepseek: { available: true, model: 'configured-text' } },
  models,
  ...patch
});
test('recommendations prefer subscription and supported effort, retaining an explicit valid model', () => {
  const simple = fixture({ phase: { id: 'phase', name: 'Summarise', assignment: {} } });
  assert.deepEqual(phaseRecommendation(simple).selection, {
    provider: 'codex',
    model: 'account-default',
    effort: 'low'
  });
  simple.phase.assignment = { provider: 'codex', model: 'chosen-model' };
  simple.phase.name = 'Research';
  assert.equal(phaseRecommendation(simple).selection.effort, 'high', 'round up to supported effort');
  assert.equal(phaseRecommendation(simple).selection.model, 'chosen-model');
  const sensitive = fixture();
  sensitive.ticket.requirements = 'Implement OAuth authentication';
  assert.equal(phaseRecommendation(sensitive).selection.effort, 'high');
});
test('permissions, connection state, manual phases, completed phases and missing catalogs are hard filters', () => {
  const f = fixture({ providers: [] });
  assert.equal(phaseRecommendation(f).selection, null);
  f.providers = ['deepseek'];
  assert.equal(phaseRecommendation(f).selection.provider, 'deepseek');
  f.connections.deepseek.available = false;
  assert.equal(phaseRecommendation(f).selection, null);
  f.providers = ['codex'];
  f.models = [];
  assert.equal(phaseRecommendation(f).selection, null);
  f.models = models;
  f.phase.assignment = { provider: 'manual' };
  assert.equal(phaseRecommendation(f).status, 'manual');
  f.phase.status = 'completed';
  assert.equal(phaseRecommendation(f).status, 'completed');
});
test('text-only workers cannot receive build/test phases or high-risk work; failures and questions are explained', () => {
  const f = fixture({ providers: ['deepseek'], phase: { id: 'phase', name: 'Build', assignment: {} } });
  assert.equal(phaseRecommendation(f).selection, null);
  f.phase.name = 'Research';
  f.ticket.requirements = 'Production payment handling';
  assert.equal(phaseRecommendation(f).selection, null);
  f.providers = ['codex'];
  f.ticket.requirements = 'Simple output';
  f.runs = [1, 2].map(() => ({ ticketId: 'ticket', phaseId: 'phase', revision: 1, status: 'failed' }));
  f.ticket.questions = [{ answer: '' }];
  const rec = phaseRecommendation(f);
  assert.equal(rec.selection.effort, 'high');
  assert.match(rec.warnings.join(' '), /questions/);
});
test('recommendation API is advisory, records run choices, preserves manual overrides and paid approval', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-recommendations-'));
  let calls = 0;
  const worker = async () => {
    calls++;
    return { outcome: 'completed', summary: 'Verified output', deliverables: ['Output'], questions: [] };
  };
  const app = createApp({
    dataDir: dir,
    checkCodex: async () => ({ available: true }),
    getModels: async () => models,
    connectionOptions: { env: {} },
    workers: { codex: worker, deepseek: worker }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const initial = await (await fetch(base + '/api/state')).json();
  const req = async (path, body) => {
    const r = await fetch(
      base + path,
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': initial.csrf },
            body: JSON.stringify(body)
          }
    );
    return { status: r.status, data: await r.json() };
  };
  const p = (await req('/api/projects', { name: 'Advice fixture', workspace: 'work', brief: 'Bounded output' })).data;
  const make = async () =>
    (
      await req('/api/tickets', {
        projectId: p.id,
        title: 'Research options',
        requirements: 'Summarise options',
        acceptance: 'Clear summary',
        phases: ['Research']
      })
    ).data;
  const ticket = await make();
  const endpoint = `/api/tickets/${ticket.id}/recommendations`;
  const before = structuredClone(app.store.get('tickets', ticket.id));
  const advice = await req(endpoint);
  assert.equal(advice.status, 200);
  assert.equal(calls, 0);
  assert.deepEqual(app.store.get('tickets', ticket.id), before);
  const selection = advice.data.recommendations[0].selection;
  const run = await req('/api/runs', {
    type: 'execute',
    ticketId: ticket.id,
    ...selection,
    effort: 'low',
    recommendationPhaseId: ticket.phases[0].id
  });
  assert.equal(run.status, 200);
  assert.equal(run.data.routing.choice, 'manual_override');
  assert.equal(run.data.effort, 'low');
  assert.equal(run.data.allowEdits, false);
  for (let i = 0; i < 100 && app.store.get('runs', run.data.id).status === 'running'; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  await req('/api/connections/deepseek', { apiKey: 'fake-test-only', model: 'configured-text' });
  app.store.put('workspace_policies', { ...app.store.get('workspace_policies', 'work'), providers: ['deepseek'] });
  const paid = await make();
  const paidRec = (await req(`/api/tickets/${paid.id}/recommendations`)).data.recommendations[0];
  assert.equal(paidRec.selection.provider, 'deepseek');
  await req('/api/billing/rates', { rates: [{ model: 'configured-text', inputUsd: 1, outputUsd: 1 }] });
  await req(`/api/tickets/${paid.id}/budget`, { budgetUsd: 1 });
  const denied = await req('/api/runs', {
    type: 'execute',
    ticketId: paid.id,
    ...paidRec.selection,
    recommendationPhaseId: paid.phases[0].id
  });
  assert.equal(denied.status, 409);
  assert.equal(calls, 1, 'recommendation never bypasses billing');
  const forbidden = await req('/api/runs', {
    type: 'execute',
    ticketId: paid.id,
    provider: 'codex',
    model: 'account-default',
    effort: 'low'
  });
  assert.equal(forbidden.status, 403);
  const input = { type: 'execute', ticketId: paid.id, ...paidRec.selection, recommendationPhaseId: paid.phases[0].id };
  const quote = (await req('/api/runs/quote', input)).data;
  assert.ok(quote.reservationUsd > 0);
  assert.equal(
    (await req('/api/runs', { ...input, approvePaid: true, quoteKey: 'stale', approvedMaxUsd: quote.reservationUsd }))
      .status,
    409
  );
  const approved = await req('/api/runs', {
    ...input,
    approvePaid: true,
    quoteKey: quote.quoteKey,
    approvedMaxUsd: quote.reservationUsd
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.routing.choice, 'recommendation');
  assert.equal(approved.data.billing.quoteKey, quote.quoteKey);
  for (let i = 0; i < 100 && app.store.get('runs', approved.data.id).status === 'running'; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  app.store.put('workspace_policies', { ...app.store.get('workspace_policies', 'work'), providers: [] });
  assert.equal((await req(endpoint)).data.recommendations[0].selection, null);
});

test('paid coding recommendations require a permitted worker, a folder and a routine ticket', () => {
  const input = fixture({
    providers: ['anthropic'],
    connections: { anthropic: { available: true, model: 'claude-workshop-1' } },
    phase: { id: 'phase', name: 'Build', assignment: {} },
    project: { path: '/trial' }
  });
  assert.equal(phaseRecommendation(input).selection?.provider, 'anthropic');
  assert.equal(phaseRecommendation({ ...input, providers: [] }).selection, null);
  assert.equal(phaseRecommendation({ ...input, project: { path: '' } }).selection, null);
  input.ticket.requirements = 'Implement OAuth authentication';
  assert.equal(phaseRecommendation(input).selection, null);
});

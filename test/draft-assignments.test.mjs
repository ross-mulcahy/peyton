import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
const catalog = [
  { model: 'default-model', isDefault: true, efforts: ['low', 'medium', 'high'] },
  { model: 'alternate-model', isDefault: false, efforts: ['low', 'high'] }
];
const result = {
  summary: 'Plan and review before execution.',
  tickets: [
    {
      title: 'Summarise ideas',
      requirements: 'Produce a grouped summary.',
      acceptance: 'Each idea appears once.',
      phases: ['Summarise', 'Research']
    },
    {
      title: 'Implement a feature',
      requirements: 'Build a local feature with tests.',
      acceptance: 'Tests pass.',
      phases: ['Implement', 'Verify']
    }
  ]
};
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-draft-assignments-'));
  let calls = 0;
  const app = createApp({
    dataDir: dir,
    checkCodex: async () => ({ available: true }),
    getModels: async () => catalog,
    connectionOptions: { env: {} },
    workers: {
      codex: async () => {
        calls++;
        return structuredClone(result);
      }
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const state = await (await fetch(base + '/api/state')).json();
  async function req(path, body) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': state.csrf },
      body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  }
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const project = (
    await req('/api/projects', { name: 'Draft assignment fixture', workspace: 'personal', brief: 'A focused plan' })
  ).data;
  const run = (
    await req('/api/runs', {
      type: 'scope',
      projectId: project.id,
      provider: 'codex',
      effort: 'medium',
      brief: 'Plan this project'
    })
  ).data;
  for (let i = 0; i < 100 && app.store.get('runs', run.id).status === 'running'; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  const preview = tickets => req(`/api/runs/${run.id}/draft-recommendations`, { tickets });
  const payload = data => ({
    recommendationsFingerprint: data.fingerprint,
    tickets: structuredClone(result.tickets).map((ticket, i) => ({
      ...ticket,
      assignments: data.tickets[i].recommendations.map(
        rec => rec.selection ?? { provider: 'manual', model: '', effort: 'medium' }
      )
    }))
  });
  const importPlan = body => req(`/api/runs/${run.id}/import`, body);
  return { app, base, req, project, run, preview, payload, importPlan, calls: () => calls };
}
test('project plan review recommends each draft phase without inference, preserves overrides and imports assignments atomically', async t => {
  const f = await fixture(t);
  const asset = await fetch(f.base + '/draft-review.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /javascript/);
  const original = structuredClone(f.app.store.get('runs', f.run.id));
  const preview = await f.preview(result.tickets);
  assert.equal(preview.status, 200);
  assert.equal(f.calls(), 1);
  assert.equal(f.app.store.all('tickets').length, 0);
  assert.deepEqual(f.app.store.get('runs', f.run.id), original);
  assert.equal(preview.data.tickets[0].recommendations[0].selection.effort, 'low');
  assert.equal(preview.data.tickets[0].recommendations[1].selection.effort, 'medium');
  const body = f.payload(preview.data);
  body.tickets[0].assignments[0] = { provider: 'codex', model: 'alternate-model', effort: 'high' };
  body.tickets[1].assignments[1] = { provider: 'manual', model: '', effort: 'medium' };
  const imported = await f.importPlan(body);
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.data.tickets[0].phases[0].assignment, body.tickets[0].assignments[0]);
  assert.equal(imported.data.tickets[1].phases[1].assignment.provider, 'manual');
  assert.ok(imported.data.tickets.every(t => t.status === 'inbox' && t.projectId === f.project.id));
  assert.equal(f.calls(), 1);
  assert.equal((await f.importPlan(body)).status, 409);
});
test('edited scope, phase order, project context, and Space policy invalidate reviewed recommendations', async t => {
  const f = await fixture(t),
    preview = (await f.preview(result.tickets)).data;
  for (const change of [body => (body.tickets[0].title += ' updated'), body => body.tickets[0].phases.reverse()]) {
    const body = f.payload(preview);
    change(body);
    assert.equal((await f.importPlan(body)).status, 409);
  }
  const project = f.app.store.get('projects', f.project.id);
  f.app.store.put('projects', { ...project, brief: 'Changed context' });
  assert.equal((await f.importPlan(f.payload(preview))).status, 409);
  const fresh = (await f.preview(result.tickets)).data;
  f.app.store.put('workspace_policies', { ...f.app.store.get('workspace_policies', 'personal'), providers: [] });
  assert.equal((await f.importPlan(f.payload(fresh))).status, 409);
  const disabled = (await f.preview(result.tickets)).data;
  assert.ok(disabled.tickets.every(t => t.recommendations.every(r => r.selection === null)));
  assert.deepEqual(disabled.providers, []);
  assert.equal(f.app.store.all('tickets').length, 0);
  assert.equal((await f.importPlan(f.payload(disabled))).status, 200, 'manual import remains available');
});
test('unsupported models/efforts and incomplete assignments are rejected without partial imports', async t => {
  const f = await fixture(t),
    preview = (await f.preview(result.tickets)).data;
  for (const change of [
    body => (body.tickets[1].assignments[0].model = 'unknown-model'),
    body => (body.tickets[1].assignments[0].effort = 'ultra'),
    body => body.tickets[1].assignments.pop()
  ]) {
    const body = f.payload(preview);
    change(body);
    assert.equal((await f.importPlan(body)).status, 400);
    assert.equal(f.app.store.all('tickets').length, 0);
    assert.equal(f.app.store.get('runs', f.run.id).imported, false);
  }
  const body = f.payload(preview);
  body.recommendationsFingerprint = 'stale';
  assert.equal((await f.importPlan(body)).status, 409);
});
test('DeepSeek recommendations and manual overrides do not authorize spending; old scope imports remain compatible', async t => {
  const f = await fixture(t);
  await f.req('/api/connections/deepseek', { apiKey: 'fake-test-only', model: 'configured-text' });
  f.app.store.put('workspace_policies', {
    ...f.app.store.get('workspace_policies', 'personal'),
    providers: ['deepseek']
  });
  const preview = (await f.preview(result.tickets)).data;
  assert.equal(preview.tickets[0].recommendations[0].selection.provider, 'deepseek');
  assert.equal(preview.tickets[1].recommendations[0].selection, null);
  const imported = (await f.importPlan(f.payload(preview))).data;
  assert.equal(f.calls(), 1);
  const started = await f.req('/api/runs', { type: 'execute', ticketId: imported.tickets[0].id });
  assert.equal(started.status, 409);
  assert.equal(f.calls(), 1);
  assert.ok(f.app.store.all('runs').every(r => r.type === 'scope'));
  const legacy = await fixture(t);
  assert.equal((await legacy.importPlan({ tickets: result.tickets })).status, 200);
});

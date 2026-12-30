import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { initializeSite, openSite } from '../lib/hosted-app.mjs';
import { buildPrompt } from '../lib/workers.mjs';
import { managerCard } from '../public/delivery-manager.js';
import { objectiveBoard } from '../public/objectives.js';

test('private planners and builders use records for growing history even on existing apps', () => {
  const project = { name: 'Service history', privateApp: true };
  for (const options of [
    { type: 'scope', brief: 'Keep an activity log.', deploymentGoal: true },
    {
      type: 'execute',
      phase: { name: 'Build' },
      ticket: {
        title: 'Track visits',
        requirements: 'Keep a list.',
        acceptance: 'Persist all entries.',
        objectiveJourney: 'generate'
      },
      allowEdits: true
    },
    {
      type: 'execute',
      phase: { name: 'Build' },
      ticket: { title: 'Add a chart', requirements: 'Chart past visits.', acceptance: 'Keep previous entries.' },
      allowEdits: true
    }
  ]) {
    const prompt = buildPrompt({ ...options, history: [], project });
    assert.ok(prompt.includes('/api/records/'), 'Growing lists need the records route.');
    assert.match(prompt, /growing lists/i);
    assert.match(prompt, /after=/);
    assert.match(prompt, /revision/);
  }
});

test('one missed save is visible at home and in the project even after a successful startup', () => {
  const project = { id: 'a', workspace: 'personal', privateApp: true, adoption: true, name: 'Log' };
  const base = { workspace: project.workspace, projectId: project.id };
  const row = {
    ...base,
    id: 'g',
    status: 'delivered',
    release: 'v1',
    ticketIds: ['t'],
    provider: 'codex',
    proof: [{ ticketId: 't', revision: 1, tree: 'h' }]
  };
  const ticket = {
    ...base,
    id: 't',
    revision: 1,
    status: 'review',
    objectiveId: 'g',
    verified: { revision: 1, tree: 'h' }
  };
  const site = {
    ...base,
    active: 'v1',
    objectiveId: 'g',
    status: 'healthy',
    nextCheckAt: new Date(Date.now() + 90000).toISOString(),
    saveHealth: { attempts: 1, rejected: 1, oversized: 1, nearLimit: false, succeeded: 0, conflicts: 0, resolved: 0 }
  };
  const state = {
    workspace: project.workspace,
    data: {
      objectives: [row],
      projects: [project],
      projectSites: [site],
      tickets: [ticket],
      runs: [],
      connections: {},
      providerPolicies: { personal: [] }
    }
  };
  for (const card of [managerCard, objectiveBoard]) {
    const view = String(card(state, project, 0));
    assert.match(view, /too large/i);
    assert.doesNotMatch(view, /app is healthy|Private app · healthy/i);
  }
  site.saveHealth = { ...site.saveHealth, oversized: 0, rejected: 0, nearLimit: true };
  assert.match(String(managerCard(state, project, 0)), /nearly full/);
  site.saveHealth = { ...site.saveHealth, nearLimit: false, succeeded: 1, resolved: 1 };
  assert.doesNotMatch(String(managerCard(state, project, 0)), /too large|nearly full|failed save/i);
});

test('5,000 separate activity records survive reopening and paginated reads', { timeout: 180000 }, async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-activity-');
  const path = join(dir, 'history'),
    origin = 'https://history.invalid';
  initializeSite(path, origin);
  let site = openSite(path);
  cleanup.defer(() => site.close());
  const files = new Map([
    ['/index.html', { body: Buffer.from('<main>Private history</main>'), contentType: 'text/html' }]
  ]);
  await site.publish(files, site.pointer(), { id: 'history', tree: 'first' }, async () => {});
  async function session() {
    const { code } = await site.admin('session', {});
    const response = await site.current().handle(
      new Request(origin + '/api/unlock', {
        method: 'POST',
        headers: { origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code })
      })
    );
    return { origin, 'Content-Type': 'application/json', cookie: response.headers.get('set-cookie').split(';')[0] };
  }
  let headers = await session();
  const route = origin + '/api/records/events';
  for (let i = 0; i < 5000; i++) {
    const response = await site.current().handle(
      new Request(route + '/event-' + i, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ revision: 0, data: { sequence: i } })
      })
    );
    assert.equal(response.status, 200);
  }
  await site.close();
  site = openSite(path);
  headers = await session();
  const found = new Set();
  let after;
  do {
    const response = await site
      .current()
      .handle(new Request(route + '?limit=50' + (after ? '&after=' + after : ''), { headers }));
    assert.equal(response.status, 200);
    const { items, next } = await response.json();
    for (const item of items) {
      assert.equal(item.id, 'event-' + item.data.sequence);
      assert.ok(!found.has(item.id));
      found.add(item.id);
    }
    after = next;
  } while (after);
  assert.equal(found.size, 5000);
});

test('the project view reports just the save counts for the active version in its own space', async t => {
  const { createApp } = await import('../server.mjs');
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-save-ui-');
  const app = createApp({
    dataDir: join(dir, 'personal'),
    goalRoot: join(dir, 'builds'),
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: false }),
    getModels: async () => []
  });
  cleanup.defer(() => app.close());
  const p = app.store.put('projects', {
    id: 'demo',
    workspace: 'personal',
    privateApp: true,
    name: 'Demo',
    path: join(dir, 'source'),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const base = { workspace: p.workspace, projectId: p.id };
  app.store.put('local_settings', {
    ...base,
    id: 'project-site:demo',
    path: p.path,
    active: 'one',
    objectiveId: 'goal',
    status: 'healthy',
    stopped: true
  });
  const counters = {
    id: 'private-save-health:demo',
    ...base,
    release: 'one',
    objective: 'goal',
    attempts: 1,
    succeeded: 0,
    rejected: 1,
    oversized: 1,
    conflicts: 0,
    resolved: 0,
    nearLimit: false,
    lastFailureAt: null,
    extra: 'synthetic detail'
  };
  app.store.put('local_settings', counters);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const read = async () =>
    (await (await fetch('http://127.0.0.1:' + app.server.address().port + '/api/state')).json()).projectSites[0]
      .saveHealth;
  assert.equal((await read())?.oversized, 1);
  assert.equal((await read()).extra, undefined);
  for (const patch of [{ workspace: 'work' }, { release: 'two' }, { objective: 'other' }]) {
    app.store.put('local_settings', { ...counters, ...patch });
    assert.equal(await read(), undefined);
  }
});

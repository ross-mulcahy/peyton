import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { autonomyLevels, autonomyLevel, validateAutonomy, queueMode } from '../lib/autonomy.mjs';
import { suspendRestoredAuthority } from '../lib/backups.mjs';
import { autonomyLevels as uiLevels, autonomyField, projectAutonomy } from '../public/autonomy.js';
import { assessment } from './decision-helpers.mjs';

const result = { outcome: 'completed', summary: 'Done.', deliverables: ['A document.'], questions: [] };

test('autonomy levels default to L1 and reject levels that are not available yet', () => {
  assert.equal(autonomyLevel({}), 'L1');
  assert.equal(autonomyLevel({ autonomy: 'L9' }), 'L1');
  assert.equal(autonomyLevel({ autonomy: 'L0' }), 'L0');
  assert.equal(validateAutonomy(undefined), 'L1');
  assert.equal(validateAutonomy('L0'), 'L0');
  assert.throws(() => validateAutonomy('L9'), /L0 to L3/);
  assert.throws(() => validateAutonomy('L3'), /not available yet/);
  assert.equal(queueMode({ autonomy: 'L0' }, 'continue'), 'one');
  assert.equal(queueMode({ autonomy: 'L1' }, 'one'), 'one');
  assert.equal(queueMode({}, undefined), 'continue');
});

test('the browser copy of the levels matches the server', () => {
  assert.deepEqual(uiLevels, autonomyLevels);
  assert.equal(projectAutonomy(null), 'L1');
  const markup = String(autonomyField({ autonomy: 'L0' }));
  assert.match(markup, /<option value="L0" selected/);
  assert.match(markup, /<option value="L3" {2}disabled>/);
});

test('a restored backup drops autopilot levels back to L1', () => {
  const project = { id: 'p', path: '', autonomy: 'L3' };
  assert.deepEqual(suspendRestoredAuthority(project, new Date().toISOString()), ['autopilot']);
  assert.equal(project.autonomy, 'L1');
  assert.deepEqual(suspendRestoredAuthority({ id: 'q', path: '', autonomy: 'L0' }, new Date().toISOString()), []);
});

test('an L0 project pauses after each phase even when the queue entry asked to continue', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-autonomy-'));
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: { codex: args => (args.run.type === 'decision' ? assessment() : result) }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(url + '/api/state')).json()).csrf;
  const request = async (path, body, method = 'POST') => {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  };
  const state = async () => (await request('/api/state', undefined, 'GET')).data;
  const rejected = await request('/api/projects', { name: 'Too far', workspace: 'personal', autonomy: 'L3' });
  assert.equal(rejected.status, 400);
  const project = (await request('/api/projects', { name: 'Ask first', workspace: 'personal', autonomy: 'L0' })).data;
  assert.equal(project.autonomy, 'L0');
  const kept = (
    await request(`/api/projects/${project.id}`, { name: 'Ask first', expectedUpdatedAt: project.updatedAt }, 'PATCH')
  ).data;
  assert.equal(kept.autonomy, 'L0');
  const ticket = (
    await request('/api/tickets', {
      projectId: project.id,
      title: 'Two phases',
      requirements: 'Produce text.',
      acceptance: 'The text is verified.',
      provider: 'codex',
      phases: [
        { name: 'Build', assignment: { provider: 'codex', model: '', effort: 'medium' } },
        { name: 'Verify', assignment: { provider: 'codex', model: '', effort: 'medium' } }
      ]
    })
  ).data;
  const job = (await request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  assert.equal(job.mode, 'one');
  let s;
  for (let i = 0; i < 250; i++) {
    s = await state();
    if (s.queue[0]?.status === 'paused') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(s.queue[0].status, 'paused');
  assert.equal(s.runs.filter(run => run.type === 'execute').length, 1);
});

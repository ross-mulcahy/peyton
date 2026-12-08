import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateResult } from '../lib/workers.mjs';
import { createApp } from '../server.mjs';
import { ticketNeedsAttention, ticketStatusSummary, runOutcome } from '../public/ui-state.js';
import { runProgress } from '../public/run-status.js';
const legacy = {
  outcome: 'needs_input',
  summary:
    'Build 8 passed fixture tests. An isolated desktop session is unavailable; the live window update remains unverified.',
  deliverables: ['Saved fixture checks passed. No system settings changed.'],
  questions: [],
  permissionRequest: null
};
test('non-actionable needs_input becomes a conservative blocker without inventing a question or completion', () => {
  const raw = structuredClone(legacy),
    result = validateResult(raw, 'execute');
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.blocker.owner, 'peyton');
  assert.equal(result.blocker.kind, 'missing_request');
  assert.deepEqual(result.deliverables, legacy.deliverables);
  assert.deepEqual(result.questions, []);
  assert.deepEqual(raw, legacy);
  assert.equal(validateResult({ ...legacy, questions: ['Which audience?'] }, 'execute').outcome, 'needs_input');
  assert.throws(() => validateResult({ ...legacy, outcome: 'blocked' }, 'execute'), /blocked result/);
  assert.throws(
    () => validateResult({ ...legacy, outcome: 'completed', blocker: result.blocker }, 'execute'),
    /Only a blocked/
  );
  assert.throws(() => validateResult({ ...result, questions: ['Do this for me?'] }, 'execute'), /blocked result/);
});
async function fixture(t, worker) {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-blocker-'));
  const app = createApp({
    dataDir: directory,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: { codex: worker }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body = {}) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    return { status: r.status, data: await r.json() };
  };
  const project = (await post('/api/projects', { name: 'Synthetic verification project', workspace: 'personal' })).data;
  const ticket = (
    await post('/api/tickets', {
      projectId: project.id,
      title: 'Verify a window update',
      requirements: 'Synthetic task.',
      acceptance: 'Observe the isolated update.',
      phases: ['Verify'],
      provider: 'codex'
    })
  ).data;
  return { app, directory, base, post, project, ticket };
}
const wait = async predicate => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw Error('Timed out waiting for fixture');
};
test('blocked output keeps evidence and phase pending, pauses queue and prevents unchanged retries without more AI', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return structuredClone(legacy);
  });
  const job = (await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' })).data;
  await wait(() => f.app.store.all('runs').some(r => r.status === 'succeeded'));
  await wait(() => f.app.store.get('queue', job.id).status === 'paused');
  const run = f.app.store.all('runs')[0],
    ticket = f.app.store.get('tickets', f.ticket.id),
    data = { tickets: [ticket], runs: [run], queue: f.app.store.all('queue') };
  assert.equal(ticket.condition, 'blocked');
  assert.equal(ticket.phases[0].status, 'pending');
  assert.equal(ticket.questions.length, 0);
  assert.equal(run.result.deliverables.length, 1);
  assert.equal(run.result.outcome, 'blocked');
  assert.equal(ticketNeedsAttention(ticket, data), false);
  assert.equal(ticketStatusSummary(ticket, data).owner, 'Peyton');
  assert.match(runOutcome(run), /Blocked/);
  assert.match(runProgress(run, Date.now(), ticket).status, /Blocked/);
  const start = await f.post('/api/runs', { type: 'execute', ticketId: ticket.id });
  assert.equal(start.status, 409);
  assert.match(start.data.error, /blocked/);
  assert.equal(calls, 1);
  assert.ok(f.app.store.all('notifications').some(n => /blocked — awaiting Peyton/.test(n.title)));
  const backup = await f.post('/api/backups');
  assert.equal(backup.status, 200);
  const exported = await (await fetch(f.base + `/api/backups/${backup.data.id}/download`)).json();
  const preview = await f.post('/api/backups/preview', { backup: exported });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const resumed = await f.post(`/api/queue/${job.id}/resume`);
  assert.equal(resumed.status, 200);
  await wait(() => f.app.store.get('queue', job.id).status === 'paused');
  assert.equal(f.app.store.all('runs').length, 1);
  assert.equal(calls, 1);
});
test('only the current failed missing-request response can be recovered, with original failure retained', async t => {
  const f = await fixture(t, async () => {
    throw Error('unused');
  });
  const run = {
    id: '11111111-1111-4111-8111-111111111111',
    type: 'execute',
    ticketId: f.ticket.id,
    projectId: f.project.id,
    phaseId: f.ticket.phases[0].id,
    revision: 1,
    status: 'failed',
    error: 'Worker returned an invalid execution result.',
    result: null,
    events: []
  };
  f.app.store.put('runs', run);
  await mkdir(join(f.directory, 'runs', run.id), { recursive: true });
  await writeFile(join(f.directory, 'runs', run.id, 'result.json'), JSON.stringify(legacy));
  const r = await f.post(`/api/runs/${run.id}/recover-blocked`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.run.result.outcome, 'blocked');
  assert.equal(r.data.run.recovery.previousStatus, 'failed');
  assert.equal(r.data.run.recovery.noWorkerCall, true);
  assert.equal(r.data.ticket.phases[0].status, 'pending');
  assert.equal((await f.post(`/api/runs/${run.id}/recover-blocked`)).status, 409);
});

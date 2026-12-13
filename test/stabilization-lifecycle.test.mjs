import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { assessment } from './decision-helpers.mjs';
import { nextStep } from '../public/next-step.js';
import { validateBackup } from '../lib/backups.mjs';

const until = async fn => {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, 20));
  }
  throw Error('Synthetic lifecycle timed out');
};

test('a complete ticket survives clarification, cancellation, capability recovery, rework, acceptance and restart', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-lifecycle-'))),
    projectPath = join(root, 'project'),
    dataDir = join(root, 'data');
  await mkdir(projectPath);
  await writeFile(join(projectPath, 'App.swift'), '// synthetic executable fixture');
  let app,
    calls = 0;
  const options = {
    dataDir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    getModels: async () => [],
    workers: {
      codex: async ({ run, signal }) => {
        if (run.type === 'decision') return assessment({ action: 'resume' });
        calls++;
        if (calls === 1)
          return {
            outcome: 'needs_input',
            summary: 'A product choice is required.',
            deliverables: [],
            questions: ['Who is this for?']
          };
        if (calls === 2)
          return new Promise((_resolve, reject) => {
            if (signal.aborted) return reject(Error('Synthetic interrupted work'));
            signal.addEventListener('abort', () => reject(Error('Synthetic interrupted work')), { once: true });
          });
        if (calls === 3)
          return {
            outcome: 'blocked',
            summary: 'The worker cannot perform the native check.',
            deliverables: [],
            questions: [],
            blocker: {
              kind: 'capability_unavailable',
              owner: 'peyton',
              reason: 'The native app check needs Peyton’s own runner.',
              nextAction: 'Run the existing isolated native smoke.'
            }
          };
        return {
          outcome: 'completed',
          summary: 'Synthetic deliverable complete.',
          deliverables: ['Synthetic output'],
          questions: []
        };
      }
    },
    verificationOptions: {
      commandImpl: async (_argv, { output }) => {
        await writeFile(
          join(output, 'report.json'),
          JSON.stringify({
            format: 'peyton-native-smoke',
            passed: true,
            version: '0.1',
            build: '1',
            checks: [{ name: 'Synthetic fixture check', passed: true }]
          })
        );
        return { passed: true, exitCode: 0, log: 'Synthetic native fixture only', error: '' };
      }
    }
  };
  const start = async () => {
    app = createApp(options);
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`,
      token = (await (await fetch(base + '/api/state')).json()).csrf;
    return {
      base,
      req: async (path, body, method = 'POST', extra = {}) => {
        const r = await fetch(base + path, {
          method,
          headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token, ...extra },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        return { status: r.status, data: await r.json() };
      }
    };
  };
  let f = await start();
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const post = async (path, body = {}) => {
    const r = await f.req(path, body);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  await post('/api/queue/settings', { paused: true });
  const project = await post('/api/projects', {
    name: 'Synthetic lifecycle',
    workspace: 'personal',
    path: projectPath,
    folderAccess: 'read-write',
    autonomy: 'L1',
    isolation: 'ticket',
    testProfile: {
      version: 1,
      enabled: true,
      autoVerify: false,
      checkAfterBuild: false,
      completePhaseOnPass: false,
      sources: ['App.swift'],
      native: { executable: 'App.swift' }
    }
  });
  const ticket = await post('/api/tickets', {
    projectId: project.id,
    title: 'A complete synthetic ticket',
    requirements: 'Create a synthetic result.',
    acceptance: 'Owner reviews the result.',
    provider: 'codex',
    phases: ['Build', 'Verify']
  });
  const current = () => app.store.get('tickets', ticket.id),
    state = async () => (await f.req('/api/state', undefined, 'GET')).data;
  const isActive = async () => (await f.req('/api/desktop/status', undefined, 'GET')).data.active;
  const first = await post('/api/runs', { type: 'execute', ticketId: ticket.id });
  await until(() => app.store.get('runs', first.id).status !== 'running');
  assert.equal(nextStep(current(), await state()).needsYou, true);
  assert.equal((await f.req('/api/runs', { type: 'execute', ticketId: ticket.id })).status, 400);
  await post(`/api/tickets/${ticket.id}/questions/${current().questions[0].id}`, { answer: 'First-time users.' });
  const decision = await until(() => {
    const r = current().decisionReviews?.at(-1);
    return r?.status === 'ready' && r;
  });
  await post(`/api/tickets/${ticket.id}/decision-reviews/${decision.id}/resolve`, { resolution: 'approve' });
  assert.equal(nextStep(current(), await state()).status, 'Paused');
  await post('/api/queue/settings', { paused: false });
  const held = await until(() => app.store.all('runs').find(r => r.type === 'execute' && r.status === 'running'));
  assert.equal(nextStep(current(), await state()).status, 'Peyton is working');
  await post(`/api/runs/${held.id}/cancel`);
  await until(async () => !(await isActive()));
  let job = await until(() => app.store.all('queue').find(j => j.ticketId === ticket.id && j.status === 'paused'));
  assert.equal(app.store.get('runs', held.id).status, 'cancelled');
  await post(`/api/queue/${job.id}/resume`);
  await until(async () => current().status === 'review' && !(await isActive()));
  assert.ok(
    app.store.all('runs').some(r => r.type === 'verification' && r.status === 'succeeded'),
    'Peyton owned the recovery check'
  );
  assert.ok(current().capabilityRecoveryAttempts?.length, 'recovery is bounded and recorded');
  const beforeRework = app.store.all('runs').map(r => r.id);
  const evidence = await f.req(`/api/tickets/${ticket.id}/review-evidence`, undefined, 'GET');
  assert.equal(evidence.status, 200);
  const denied = await f.req(`/api/tickets/${ticket.id}/review-evidence`, undefined, 'GET', {
    Origin: 'https://foreign.example'
  });
  assert.equal(denied.status, 403);
  assert.equal(
    (await f.req(`/api/tickets/00000000-0000-4000-8000-000000000000/review-evidence`, undefined, 'GET')).status,
    404
  );
  const reviewBody = () => ({ revision: current().revision, expectedUpdatedAt: current().updatedAt });
  await post(`/api/tickets/${ticket.id}/review`, {
    ...reviewBody(),
    decision: 'request_changes',
    feedback: 'Make the synthetic output clearer.'
  });
  await until(async () => current().status === 'review' && !(await isActive()));
  assert.ok(calls >= 7, 'Build and Verify reran after the requested changes');
  for (const id of beforeRework) assert.ok(app.store.get('runs', id));
  assert.equal(
    (
      await f.req(`/api/tickets/${ticket.id}/review`, {
        ...reviewBody(),
        decision: 'accept',
        expectedUpdatedAt: 'stale'
      })
    ).status,
    409
  );
  await post(`/api/tickets/${ticket.id}/review`, { ...reviewBody(), decision: 'accept' });
  assert.equal(nextStep(current(), await state()).status, 'Done');
  const backup = await post('/api/backups');
  const saved = await (await fetch(f.base + `/api/backups/${backup.id}/download`)).json();
  validateBackup(saved);
  const runs = app.store.all('runs').length;
  await app.close();
  f = await start();
  assert.equal(current().status, 'done');
  assert.equal(app.store.all('runs').length, runs);
  assert.equal(current().reviews.length, 2);
});

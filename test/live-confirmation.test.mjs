import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { assessment } from './decision-helpers.mjs';
import { ticketStatusSummary, primaryAction } from '../public/ui-state.js';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'peyton-live-')),
    bundle = 'build/Mail.app';
  await mkdir(join(root, bundle, 'Contents'), { recursive: true });
  await writeFile(
    join(root, bundle, 'Contents/Info.plist'),
    '<plist><dict><key>CFBundleVersion</key><string>24</string><key>CFBundleShortVersionString</key><string>0.3.1</string></dict></plist>'
  );
  await writeFile(join(root, bundle, 'Contents/code'), 'original');
  let calls = 0,
    checks = 0;
  const app = createApp({
    dataDir: root + '-data',
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async ({ run }) => {
        calls++;
        return run.type === 'decision'
          ? assessment({ action: 'ready_for_review' })
          : { outcome: 'completed', summary: 'Mock checks only.', deliverables: [], questions: [] };
      }
    },
    verificationOptions: {
      commandImpl: async () => {
        checks++;
        return { passed: true, exitCode: 0, log: 'pass', error: '' };
      }
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const req = async (path, body, method = 'POST') => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    return { status: r.status, data: await r.json() };
  };
  const p = (
    await req('/api/projects', {
      name: 'Mail',
      workspace: 'personal',
      path: root,
      folderAccess: 'read-write',
      testProfile: {
        version: 1,
        autoVerify: true,
        commands: [{ name: 'mock checks', kind: 'test', argv: ['/usr/bin/true'] }],
        sources: ['build/Mail.app/Contents/code'],
        targets: ['build/Mail.app/Contents/Info.plist', 'build/Mail.app/Contents/code']
      }
    })
  ).data;
  const ticket = (
    await req('/api/tickets', {
      projectId: p.id,
      title: 'Gmail',
      requirements: 'Read Inbox.',
      acceptance: 'Inbox and Refresh work.',
      provider: 'codex',
      phases: ['Build', 'Verify']
    })
  ).data;
  const get = () => app.store.get('tickets', ticket.id),
    endpoint = `/api/tickets/${ticket.id}/live-confirmation`;
  const until = async fn => {
    for (let i = 0; i < 500; i++) {
      if (fn()) return;
      await new Promise(r => setTimeout(r, 5));
    }
    throw Error('Timed out');
  };
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true }).then(() => rm(root + '-data', { recursive: true, force: true }));
  });
  return { app, root, bundle, ticket, p, req, get, endpoint, until, counts: () => ({ calls, checks }) };
}
test('queue stops after one automated check and waits for exact-build owner result; review cannot bypass it', async t => {
  const f = await fixture(t);
  assert.equal((await f.req(f.endpoint, { action: 'configure', bundle: f.bundle })).status, 200);
  await f.req('/api/queue', { ticketId: f.ticket.id });
  await f.until(() => f.get().liveConfirmation.status === 'awaiting_confirmation');
  await f.until(() => f.app.store.all('queue')[0].status === 'paused');
  const current = f.get(),
    gate = current.liveConfirmation;
  assert.equal(current.phases[1].status, 'pending');
  assert.deepEqual(f.counts(), { calls: 1, checks: 1 });
  const data = { runs: [], tickets: [current], queue: f.app.store.all('queue') };
  assert.match(ticketStatusSummary(current, data).headline, /real Gmail/);
  assert.equal(primaryAction(current, data).key, 'live');
  for (const type of ['execute', 'verification'])
    assert.equal((await f.req('/api/runs', { type, ticketId: current.id })).status, 409);
  assert.equal(
    (
      await f.req(`/api/tickets/${current.id}/review`, {
        decision: 'accept',
        revision: current.revision,
        expectedUpdatedAt: current.updatedAt
      })
    ).status,
    409
  );
  assert.equal(
    (await f.req(`/api/tickets/${current.id}/phases/${current.phases[1].id}/complete`, { evidence: 'Mocks passed' }))
      .status,
    409
  );
  assert.notEqual(f.get().status, 'review');
  assert.equal(f.get().liveConfirmation.status, 'awaiting_confirmation');
  const input = { sha256: gate.artifact.sha256, observedBuild: gate.artifact.label, inbox: 'yes', refresh: 'yes' };
  assert.equal((await f.req(f.endpoint, { ...input, observedBuild: '0.3.0 · Build 23' })).status, 409);
  assert.equal((await f.req(f.endpoint, { ...input, refresh: undefined })).status, 400);
  assert.equal((await f.req(f.endpoint, input)).status, 200);
  await f.until(() => f.get().decisionReviews.at(-1)?.status === 'ready');
  assert.equal(f.get().liveConfirmation.status, 'confirmed');
  assert.equal(f.get().liveConfirmation.history.length, 1);
  assert.deepEqual(f.counts(), { calls: 2, checks: 1 });
  assert.equal((await f.req(f.endpoint, input)).status, 409);
  const review = f.get().decisionReviews.at(-1);
  assert.equal(
    (await f.req(`/api/tickets/${current.id}/decision-reviews/${review.id}/resolve`, { resolution: 'approve' })).status,
    200
  );
  assert.equal(f.get().status, 'review');
});
test('changed bundle rejects old confirmation and failure preserves evidence without an automatic retry', async t => {
  const f = await fixture(t);
  await f.req(f.endpoint, { action: 'configure', bundle: f.bundle });
  await f.req('/api/queue', { ticketId: f.ticket.id });
  await f.until(() => f.get().liveConfirmation.status === 'awaiting_confirmation');
  const gate = f.get().liveConfirmation,
    input = {
      sha256: gate.artifact.sha256,
      observedBuild: gate.artifact.label,
      inbox: 'yes',
      refresh: 'no',
      feedback: 'Refresh showed an error.'
    };
  await writeFile(join(f.root, f.bundle, 'Contents/code'), 'changed');
  assert.equal((await f.req(f.endpoint, input)).status, 409);
  assert.equal(f.get().liveConfirmation.history.length, 0);
  await writeFile(join(f.root, f.bundle, 'Contents/code'), 'original');
  assert.equal((await f.req(f.endpoint, input)).status, 200);
  await f.until(() => f.get().decisionReviews.at(-1)?.status === 'ready');
  assert.equal(f.get().liveConfirmation.status, 'failed');
  assert.ok(f.get().phases.every(p => p.status === 'pending'));
  assert.equal(f.get().liveConfirmation.history[0].refresh, 'no');
  assert.equal(f.counts().checks, 1);
});
test('configuration adopts unchanged passing checks and supersedes only explicitly selected old questions', async t => {
  const f = await fixture(t);
  let current = f.get();
  current.phases[0].status = 'completed';
  f.app.store.put('tickets', current);
  const run = await f.req('/api/runs', { type: 'verification', ticketId: current.id });
  await f.until(() => f.app.store.get('runs', run.data.id).status !== 'running');
  current = f.get();
  current.questions.push({ id: 'old-demo', question: 'Does Offline Demo work?', answer: '' });
  f.app.store.put('tickets', current);
  const result = await f.req(f.endpoint, { action: 'configure', bundle: f.bundle, replaceQuestionIds: ['old-demo'] });
  assert.equal(result.status, 200);
  assert.equal(f.get().liveConfirmation.status, 'awaiting_confirmation');
  assert.equal(f.get().questions[0].answerOrigin, 'workflow');
  assert.equal(f.get().phases[1].status, 'pending');
  assert.deepEqual(f.counts(), { calls: 0, checks: 1 });
});

test('enabling live confirmation after mock-only Verify completed reuses matching evidence without repeating checks', async t => {
  const f = await fixture(t);
  let current = f.get();
  current.phases[0].status = 'completed';
  f.app.store.put('tickets', current);
  const run = await f.req('/api/runs', { type: 'verification', ticketId: current.id });
  await f.until(() => f.app.store.get('runs', run.data.id).status !== 'running');
  current = f.get();
  current.phases[1].status = 'completed';
  current.phases[1].evidence = 'Mock-only verifier finished';
  current.status = 'review';
  f.app.store.put('tickets', current);
  const configured = await f.req(f.endpoint, { action: 'configure', bundle: f.bundle });
  assert.equal(configured.status, 200);
  assert.equal(f.get().liveConfirmation.status, 'awaiting_confirmation');
  assert.equal(f.get().phases[1].status, 'pending');
  assert.deepEqual(f.counts(), { calls: 0, checks: 1 });
});

test('owners can configure their own live checks for any service; legacy Gmail checks remain the default', async t => {
  const f = await fixture(t);
  assert.equal(
    (await f.req(f.endpoint, { action: 'configure', bundle: f.bundle, plan: { service: 'Stripe', checks: [] } }))
      .status,
    400
  );
  const plan = {
    service: 'Stripe',
    instructions: 'Use the test-mode dashboard.',
    checks: ['Did a real test-mode payment succeed?', { question: 'Did the receipt email arrive?' }]
  };
  assert.equal((await f.req(f.endpoint, { action: 'configure', bundle: f.bundle, plan })).status, 200);
  const configured = f.get().liveConfirmation;
  assert.deepEqual(
    configured.plan.checks.map(c => c.id),
    ['check1', 'check2']
  );
  assert.match(f.get().changeLog.at(-1).text, /real Stripe/);
  assert.doesNotMatch(f.get().changeLog.at(-1).text, /Gmail/);
  await f.req('/api/queue', { ticketId: f.ticket.id });
  await f.until(() => f.get().liveConfirmation.status === 'awaiting_confirmation');
  await f.until(() => f.app.store.all('queue')[0].status === 'paused');
  assert.match(f.app.store.all('queue')[0].reason, /real Stripe confirmation/);
  const current = f.get(),
    gate = current.liveConfirmation,
    data = { runs: [], tickets: [current], queue: f.app.store.all('queue') };
  assert.match(ticketStatusSummary(current, data).headline, /real Stripe/);
  assert.equal(primaryAction(current, data).label, 'Confirm real Stripe');
  const input = { sha256: gate.artifact.sha256, observedBuild: gate.artifact.label, 'check-check1': 'yes' };
  assert.equal((await f.req(f.endpoint, input)).status, 400);
  assert.equal(
    (await f.req(f.endpoint, { ...input, 'check-check2': 'no', feedback: 'No email after five minutes.' })).status,
    200
  );
  const observation = f.get().liveConfirmation.history[0];
  assert.deepEqual(observation.results, { check1: 'yes', check2: 'no' });
  assert.equal(observation.inbox, undefined);
  assert.equal(f.get().liveConfirmation.status, 'failed');
  assert.match(f.get().notes.at(-1).text, /live Stripe failure.*receipt email arrive\? no/);
});

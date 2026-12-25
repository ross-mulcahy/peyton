import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createStore } from '../lib/store.mjs';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { createSourceControl } from '../lib/source-control.mjs';
import { createAutopilot } from '../lib/autopilot.mjs';
import { historicalPlan } from '../lib/historical-evidence.mjs';
import { missionReadiness } from '../lib/mission-readiness.mjs';
import { planSignature } from '../lib/queue.mjs';
import { ticketBudgetReason } from '../lib/mission-budget.mjs';
import { ticketView } from '../lib/ticket-folder.mjs';
import { digest } from '../lib/blocker-plan.mjs';
import { verifiedForDependents } from '../lib/autonomy.mjs';
import { blockers } from '../lib/planning.mjs';
import { createHash } from 'node:crypto';

async function fixture(t, manual = true) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-history-');
  const dataDir = join(dir, 'data'),
    path = join(dir, 'project');
  await mkdir(path);
  await writeFile(join(path, 'render.js'), 'original');
  const store = createStore(dataDir);
  cleanup.defer(() => store.close());
  const p = store.put('projects', {
    id: 'p',
    workspace: 'personal',
    path,
    name: 'Demo',
    updatedAt: '2026',
    autonomy: 'L4',
    integration: true,
    isolation: 'ticket',
    folderAccess: { path, mode: 'read-write' },
    signing: { status: 'approved', projectPath: path, bundle: 'Demo.app', identitySha1: 'd'.repeat(40) },
    testProfile: {
      version: 1,
      enabled: true,
      autoVerify: true,
      sources: ['render.js'],
      targets: ['render.js'],
      commands: [{ name: 'Tests', kind: 'test', argv: ['test'] }]
    }
  });
  const copy = await createWorkspace({ dataDir, projectId: p.id, ticketId: 'target', folder: path });
  const ticket = store.put('tickets', {
    id: 'target',
    title: 'Preview',
    projectId: p.id,
    workspace: p.workspace,
    revision: 2,
    status: 'ready',
    condition: 'cancelled',
    updatedAt: '2026',
    requirements: 'Render safely',
    acceptance: 'Correct rendering\nConfirm both builds before final acceptance.',
    questions: [],
    dependencies: [],
    provider: 'codex',
    phases: [
      { name: 'Build', status: 'completed', id: 'build' },
      { name: 'Automated verification', status: 'pending', id: 'test' }
    ],
    workCopy: { ...copy, status: 'active', folder: path },
    notes: [
      { id: 'owner', comparisonId: 'pair', createdAt: '2026-01-03', text: 'Build 11 — worked\nBuild 12 — passed' }
    ],
    recoveryReceipt: {
      missionId: 'saved',
      summary: 'Prior proof',
      revision: 2,
      runId: 'past',
      phaseId: 'test',
      previousBlocker: { phaseId: 'test', revision: 2, runId: 'blocked' }
    }
  });
  const child = store.put('tickets', {
    id: 'child',
    title: 'Follow-up',
    workspace: p.workspace,
    projectId: p.id,
    dependencies: [ticket.id],
    status: 'inbox',
    revision: 1,
    provider: 'codex',
    questions: [],
    phases: [{ id: 'next', name: 'Build', status: 'pending' }]
  });
  const job = store.put('queue', {
    id: 'job',
    updatedAt: 'first',
    ticketId: ticket.id,
    projectId: p.id,
    mode: 'continue',
    accessMode: 'inherit',
    status: 'paused',
    manualPause: manual,
    waitingOn: manual ? 'owner' : 'external',
    budgetHeld: !manual,
    signature: planSignature(ticket, p),
    activeRunId: 'stop',
    runIds: ['edit', 'check', 'review', 'stop']
  });
  const done = Promise.withResolvers();
  const queue = {
    current: id =>
      id === ticket.id && store.get('queue', job.id).status === 'paused' ? store.get('queue', job.id) : null,
    preferences: () => ({ paused: false }),
    list: () => store.all('queue'),
    kick: () => done.resolve(),
    enqueue: () => assert.fail('Unexpected worker')
  };
  const app = {
    dataDir,
    store,
    queue,
    hasActive: () => false,
    projectPath: async x => x,
    active: new Map(),
    allowedProviders: () => ['codex']
  };
  app.sourceControl = createSourceControl(app);
  cleanup.defer(() => app.sourceControl.close());
  await app.sourceControl.checkpoint(p, ticket, 'Initial');
  await writeFile(join(copy.path, 'render.js'), 'updated');
  const checkpoint = await app.sourceControl.checkpoint(p, ticket, 'Cancelled edit', 'edit');
  const cp = { runId: 'edit', phaseId: 'build', sha: checkpoint.sha };
  const context = { project: { ...ticketView(p, ticket), localWorkers: true }, ticket };
  const common = {
    projectId: p.id,
    ticketId: ticket.id,
    revision: 2,
    queueId: job.id,
    phaseId: 'build',
    status: 'succeeded',
    context
  };
  const fileHash = createHash('sha256').update('updated').digest('hex');
  const fingerprint = { sha256: digest([['render.js', fileHash]]) };
  const report = {
    passed: true,
    source: fingerprint,
    targets: fingerprint,
    checks: [
      { kind: 'code-signing', passed: true, bundle: 'Demo.app', identitySha1: p.signing.identitySha1 },
      { kind: 'test', name: 'Tests', passed: true, tests: { status: 'observed', count: 3 } },
      { kind: 'native-smoke', passed: true, nativeBuild: '15' }
    ]
  };
  const put = entry => store.put('runs', { ...common, ...entry });
  put({ id: 'past', type: 'verification', provider: 'local', phaseId: 'test', report, endedAt: '2026-01-01' });
  put({ id: 'blocked', type: 'execute', phaseId: 'test', result: { outcome: 'blocked' }, endedAt: '2026-01-02' });
  put({ id: 'prior', type: 'execute', result: { outcome: 'completed' } });
  const cancelled = {
    type: 'execute',
    status: 'cancelled',
    error: ticketBudgetReason,
    tokenAllowance: 1000,
    sourceCheckpoint: checkpoint
  };
  put({ ...cancelled, id: 'edit', activityLedger: { files: ['render.js'] } });
  put({
    id: 'check',
    type: 'verification',
    provider: 'local',
    report,
    postBuild: { buildRunId: 'edit', checkpoint: cp },
    startedAt: '2026-01-05'
  });
  put({
    id: 'review',
    type: 'review',
    reviewOf: { checkpoint: cp, buildRunIds: ['prior', 'edit'], files: ['render.js'], truncated: false },
    review: {
      verdict: 'approve',
      findings: [],
      criteria: [
        { id: 'AC1', status: 'met', evidence: 'Tests' },
        { id: 'AC2', status: 'met', evidence: 'Earlier build confirmations are saved in the paired receipt.' }
      ]
    }
  });
  put({
    ...cancelled,
    id: 'stop',
    phaseId: 'test',
    sourceCheckpoint: { ...checkpoint, changed: false },
    activityLedger: { files: [] }
  });
  store.put('local_settings', {
    id: 'recovery-evidence:saved',
    projectId: p.id,
    ticketId: ticket.id,
    receipt: {
      ticketId: ticket.id,
      missionId: 'saved',
      sourceRunId: 'blocked',
      summary: 'Prior proof',
      passed: true,
      resolved: true,
      phaseCompleted: true,
      outstanding: [],
      completedAt: '2026-01-04'
    }
  });
  store.put('local_settings', {
    id: 'comparison:target',
    ticketId: ticket.id,
    projectId: p.id,
    revision: 2,
    pairId: 'pair',
    at: '2026-01-02',
    runId: 'past',
    binding: digest([p.id, p.path, p.signing, p.testProfile, ticket.id, ticket.revision, copy.path]),
    builds: ['11', '12'].map((build, i) => ({
      build,
      label: 'Build ' + build,
      identifier: 'demo',
      version: '1',
      cdhash: String(i).repeat(40),
      sha256: String(i).repeat(64)
    }))
  });
  app.autopilot = createAutopilot({ app, store, queue, notify: () => {} });
  cleanup.defer(() => app.autopilot.close());
  const preview = () => missionReadiness(app, p);
  const options = {
    localWorkers: true,
    offlineRecovery: true,
    subscriptionOnly: true,
    maxMinutes: 2,
    maxTokens: 1000,
    ticketTokens: 1000,
    plan: preview().plan,
    selection: [{ ticketId: ticket.id, queueVersion: job.updatedAt, resumeHeld: manual }]
  };
  const start = patch => app.autopilot.start(p.id, { ...options, ...patch });
  const finish = async () => {
    await done.promise;
    return app.autopilot.status(p.id);
  };
  return { p, ticket, job, store, child, options, preview, start, finish };
}
for (const manual of [true, false])
  test(
    'recheck saved verification with ' + (manual ? 'an explicit owner resume' : 'an obsolete technical hold'),
    async t => {
      const { p, ticket, job, child, store, options, preview, start, finish } = await fixture(t, manual);
      const row = preview().rows.find(r => r.ticketId === ticket.id);
      assert.equal(row.status, manual ? 'held' : 'ready');
      assert.equal(row.reconciliation?.kind, 'historical');
      if (manual) {
        assert.throws(() => start({ selection: [{ ...options.selection[0], resumeHeld: false }] }), /current tickets/);
        assert.throws(() => start({ offlineRecovery: false }), /local evidence/);
        assert.equal(store.get('queue', job.id).manualPause, true);
      }
      const before = store.all('runs').length;
      const m = start(manual ? {} : { offlineRecovery: false, selection: undefined });
      assert.ok(m.offlineRecovery && !m.testingVersion && !m.inboxPolicy);
      const outcome = await finish();
      assert.equal(outcome.status, 'finished', outcome.stopReason);
      assert.equal(outcome.report.tokens, 0);
      assert.deepEqual(outcome.checks[0].impact, { cleared: [child.id], unlocked: [child.id] });
      const updated = store.get('tickets', ticket.id);
      assert.equal(updated.status, 'review');
      assert.ok(verifiedForDependents(updated));
      assert.equal(updated.completion.criteria.at(-1).state, 'met');
      assert.deepEqual(updated.completion.reconciliation.history.observation.builds, ['11', '12']);
      assert.equal(updated.completion.reconciliation.manualResume, manual);
      assert.equal(store.get('queue', job.id).status, 'completed');
      assert.equal(store.all('runs').length, before);
      assert.equal(await readFile(join(p.path, 'render.js'), 'utf8'), 'original');
      assert.equal(blockers(child, store.all('tickets')).length, 1);
      assert.throws(() => start({}), /current tickets|plan changed/);
    }
  );
test('stale, contradictory or incomplete historical evidence never clears an owner hold', async t => {
  const { p, ticket, job, store, start } = await fixture(t);
  const plan = () => historicalPlan(store, p, ticket, job);
  assert.ok(plan());
  for (const [table, id, alter] of [
    ['runs', 'past', r => (r.report.source.sha256 = 'stale')],
    ['runs', 'check', r => (r.report.checks[0].identitySha1 = 'other')],
    ['runs', 'review', r => (r.review.criteria[0].status = 'unclear')],
    ['runs', 'review', r => (r.review.criteria[1].status = 'unclear')],
    ['runs', 'review', r => (r.review.verdict = 'changes_requested')],
    ['runs', 'stop', r => r.activityLedger.files.push('render.js')],
    ['runs', 'stop', r => (r.error = 'Cancelled by owner')],
    ['runs', 'stop', r => (r.sourceCheckpoint.sha = 'other')],
    ['local_settings', 'recovery-evidence:saved', r => r.receipt.outstanding.push('missing')],
    ['local_settings', 'comparison:target', r => (r.builds[0].sha256 = r.builds[1].sha256)]
  ]) {
    const row = store.get(table, id),
      old = structuredClone(row);
    alter(row);
    store.put(table, row);
    assert.equal(plan(), undefined, id);
    store.put(table, old);
  }
  for (const notes of [[], [{ ...ticket.notes[0], text: 'Build 11 — failed\nBuild 12 — passed' }]])
    assert.equal(
      historicalPlan(store, p, { ...ticket, notes }, { ...job, signature: planSignature({ ...ticket, notes }, p) }),
      undefined
    );
  store.put('queue', { ...job, updatedAt: 'changed' });
  assert.throws(() => start({}), /current tickets/);
});
test('drift on disk fails closed and leaves the original queue untouched', async t => {
  const { ticket, store, job, start, finish } = await fixture(t);
  await writeFile(join(ticket.workCopy.path, 'render.js'), 'newer');
  start({});
  assert.equal((await finish()).status, 'stopped');
  assert.deepEqual(store.get('queue', job.id), job);
  assert.equal(store.get('tickets', ticket.id).status, 'ready');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { beginArtifacts, finishArtifacts } from '../lib/artifacts.mjs';
import { randomUUID } from 'node:crypto';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { containedFailure } from '../lib/failure-scope.mjs';
import { planUnchanged, planSignature } from '../lib/queue.mjs';
import { observationOnly } from '../lib/code-review.mjs';
import { recoveryAllowed, outcomeScope, retryBudgetHold } from '../lib/mission-budget.mjs';
import { repairableTicket } from '../lib/outcome-autopilot.mjs';
import { suspendRestoredAuthority } from '../lib/backups.mjs';
import { dependencyActions, autonomyMetrics, projectDelivery } from '../public/project-delivery.js';

const project = {
  id: 'p',
  workspace: 'work',
  autonomy: 'L4',
  path: '/p',
  isolation: 'ticket',
  folderAccess: { mode: 'read-write', path: '/p' }
};
const ticket = {
  id: 'a',
  title: 'A',
  projectId: 'p',
  workspace: 'work',
  status: 'ready',
  revision: 1,
  phases: [{ id: 'b', name: 'Build', status: 'pending' }],
  questions: [],
  workCopy: { status: 'active', folder: '/p', path: '/copy' }
};
const job = {
  id: 'j',
  ticketId: 'a',
  projectId: 'p',
  mode: 'continue',
  status: 'paused',
  activeRunId: 'r',
  waitingOn: 'failure',
  accessMode: 'inherit',
  signature: planSignature(ticket, project)
};
const run = {
  id: 'r',
  ticketId: 'a',
  projectId: 'p',
  phaseId: 'b',
  queueId: 'j',
  revision: 1,
  allowEdits: true,
  type: 'execute',
  status: 'failed',
  failureKind: 'risk_probe',
  startedAt: '2026-03-02',
  endedAt: '2026-03-03',
  context: { project: { path: '/copy', projectFolder: '/p' }, ticket }
};
const state = { level: 'L4', ticketIds: ['a'], startedAt: '2026-03-01', repairs: [] };
test('AU-16: one repair requires current evidence, a matching isolated copy and inherited access', () => {
  assert.equal(repairableTicket(state, project, ticket, job, [run]).index, 0);
  for (const patch of [
    { failureKind: 'unknown' },
    { postBuild: {} },
    { queueId: 'other' },
    { startedAt: '2025' },
    { allowEdits: false },
    { status: 'cancelled' },
    { revision: 2 },
    { context: {} }
  ])
    assert.equal(repairableTicket(state, project, ticket, job, [{ ...run, ...patch }]), null);
  for (const patch of [
    { mode: 'one' },
    { manualPause: true },
    { pauseRequested: true },
    { signature: 'stale' },
    { accessMode: 'read-only' }
  ])
    assert.equal(repairableTicket(state, project, ticket, { ...job, ...patch }, [run]), null);
  for (const patch of [
    { questions: [{ question: 'Need input' }] },
    { condition: 'workflow_loop' },
    { liveConfirmation: {} },
    { executionBlocker: {} },
    { phases: [{ ...ticket.phases[0], checkFailures: 3 }] }
  ])
    assert.equal(repairableTicket(state, project, { ...ticket, ...patch }, job, [run]), null);
  assert.equal(repairableTicket({ ...state, repairs: [{ ticketId: 'a' }] }, project, ticket, job, [run]), null);
  assert.equal(repairableTicket({ ...state, level: 'L3' }, project, ticket, job, [run]), null);
  const restored = { ...project, path: '', folderAccess: null };
  suspendRestoredAuthority(restored, new Date().toISOString());
  assert.equal(restored.autonomy, 'L1');
});

test('DL-06: dependency sets deduplicate diamonds, skip cycles and respect verification', () => {
  const dep = (id, ...dependencies) => ({ ...ticket, id, dependencies });
  const groups = dependencyActions(
    [
      ticket,
      dep('b', 'a'),
      dep('c', 'a'),
      dep('d', 'b', 'c'),
      dep('e'),
      dep('f', 'a', 'e'),
      dep('x', 'x'),
      dep('y', 'missing')
    ],
    project
  );
  assert.deepEqual(
    groups.map(g => [g.roots.map(t => t.id), g.affected.map(t => t.id)]),
    [
      [['a'], ['b', 'c', 'd']],
      [['a', 'e'], ['f']]
    ]
  );
  const verified = { ...ticket, verified: { revision: 1 }, status: 'review', phases: [{ status: 'completed' }] };
  assert.equal(dependencyActions([verified, dep('b', 'a')], project).length, 0);
  assert.equal(dependencyActions([verified, { ...dep('b', 'a'), status: 'review' }], project).length, 1);
});

test('DL-07: intervention measurement distinguishes missing data, rejected claims and phase recovery', () => {
  const tickets = [
    {
      ...ticket,
      title: '<unsafe>',
      reviews: [
        { at: '2026-01-03', decision: 'accept' },
        { at: '2026-01-02', decision: 'request_changes' }
      ],
      questions: [{ question: 'How?' }, { question: ' how? ' }]
    }
  ];
  const runs = [
    { ...run, claimCheck: { passed: false }, rejectedResult: { outcome: 'completed' } },
    { ...run, startedAt: '2026-03-04', status: 'succeeded', result: { outcome: 'completed' } }
  ];
  assert.deepEqual(autonomyMetrics(tickets, runs), {
    first: 0,
    reviewed: 1,
    repeats: 1,
    failures: 1,
    recovered: 1,
    rejected: 1,
    readOnlyChanges: 0,
    permissions: 0
  });
  const html = String(projectDelivery(project, { projects: [project], tickets, runs: [], queue: [] }, String));
  assert.match(html, /No observations/);
  assert.match(html, /&lt;unsafe&gt;/);
  assert.doesNotMatch(html, /<unsafe>/);
});

test('AU-52: project QA retains unobserved checks as gaps and does not approve any tickets', async t => {
  const { app, post, p } = await candidateFixture(t);
  const before = app.store.all('tickets');
  const report = await post('projects/' + p.id + '/quality', {});
  assert.ok(report.rows.length >= 4 && report.rows.every(r => r.status === 'missing'));
  assert.deepEqual(app.store.all('tickets'), before);
  assert.ok(app.store.get('local_settings', 'quality:' + p.id).enabled);
  assert.ok(!app.store.all('local_settings').some(s => s.id === 'delivery:' + p.id));
});

async function savedChange(path, folder) {
  const id = randomUUID();
  const baseline = await beginArtifacts(path, ['a']);
  baseline.root = folder;
  return {
    id,
    ...(await finishArtifacts(baseline, [], join(path, '..', 'workspace', 'runs', id), new AbortController().signal))
  };
}
async function candidateFixture(t, reviewer = null, hold = null) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-l4-')));
  const path = join(dir, 'project'),
    dataDir = join(dir, 'workspace');
  await mkdir(path);
  await writeFile(join(path, 'a'), 'original');
  const calls = [];
  let reject = false;
  const app = createApp({
    dataDir,
    workers: {
      codex: async ({ run }) => {
        if (reviewer && run.type === 'review') return reviewer(run);
        throw Error('Synthetic stop');
      }
    },
    checkCodex: async () => ({ available: !!reviewer }),
    connectionOptions: { env: {} },
    getModels: async () => [],
    verificationOptions: {
      commandImpl: async (_, { root, signal }) => {
        calls.push(await readFile(join(root, 'a'), 'utf8'));
        if (hold) return hold(signal);
        if (reject && calls.at(-1) === 'candidate')
          return { passed: false, log: 'AssertionError: expected a compatible value', exitCode: 1 };
        return { passed: true, log: '1 passed', exitCode: 0 };
      }
    }
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const { csrf } = await (await fetch(url + '/api/state')).json();
  const post = async (route, body) => {
    const res = await fetch(url + '/api/' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const value = await res.json();
    assert.equal(res.status, 200, value.error);
    return value;
  };
  const p = await post('projects', {
    name: 'Isolated',
    workspace: reviewer ? 'personal' : 'work',
    path,
    isolation: 'ticket',
    integration: true,
    autonomy: 'L4',
    folderAccess: 'read-write',
    testProfile: { version: 1, sources: ['a'], commands: [{ name: 'Compatibility', kind: 'test', argv: ['test'] }] }
  });
  const item = app.store.newTicket(p, { title: 'First' });
  const copy = await createWorkspace({ folder: path, dataDir, projectId: p.id, ticketId: item.id });
  await writeFile(join(copy.path, 'a'), 'candidate');
  app.store.put('tickets', {
    ...item,
    status: 'review',
    phases: item.phases.map(p => ({ ...p, status: 'completed' })),
    workCopy: { ...copy, status: 'active', folder: path }
  });
  return {
    app,
    post,
    p,
    path,
    item,
    copy,
    calls,
    failChecks: () => {
      reject = true;
    }
  };
}

test('DL-08: L4 checks candidate and project independently once, never applies or accepts files', async t => {
  const { app, post, p, path, item, copy, calls, failChecks } = await candidateFixture(t);
  await post('projects/' + p.id + '/autopilot', { action: 'start' });
  const mission = () => app.store.get('local_settings', 'autopilot:' + p.id);
  for (let i = 0; i < 300 && mission().status === 'running'; i++) await new Promise(r => setTimeout(r, 15));
  assert.equal(mission().status, 'finished', JSON.stringify(mission().checks));
  assert.deepEqual(calls, ['candidate', 'original']);
  assert.equal(app.store.get('tickets', item.id).status, 'review');
  assert.equal(await readFile(join(path, 'a'), 'utf8'), 'original');
  assert.equal(app.store.get('local_settings', 'delivery:' + p.id).passed, true);
  assert.equal((await post('projects/' + p.id + '/delivery', {})).passed, true);
  assert.equal(calls.length, 3);
  const review = app.store.get('tickets', item.id);
  const completed = {
    ...job,
    id: 'old-job',
    projectId: p.id,
    ticketId: item.id,
    status: 'completed',
    signature: planSignature(review, p)
  };
  app.store.put('queue', completed);
  app.store.put('runs', {
    ...run,
    id: 'previous',
    ticketId: item.id,
    projectId: p.id,
    phaseId: review.phases[0].id,
    queueId: completed.id,
    status: 'succeeded',
    context: { project: { ...p, path: copy.path, projectFolder: path }, ticket: review },
    result: { outcome: 'completed' }
  });
  failChecks();
  await post('projects/' + p.id + '/autopilot', { action: 'start' });
  for (let i = 0; i < 300 && !mission().repairs.length && mission().status === 'running'; i++)
    await new Promise(r => setTimeout(r, 15));
  assert.equal(mission().repairs.length, 1, JSON.stringify(mission().checks));
  const repaired = app.store.get('tickets', item.id);
  assert.equal(repaired.phases[0].status, 'pending');
  assert.match(repaired.notes.at(-1).text, /Compatibility/);
  const repairJob = app.store.get('queue', mission().repairs[0].jobId);
  assert.equal(repairJob.accessMode, 'inherit');
  assert.equal(repairJob.approval, null);
  assert.equal(await readFile(join(path, 'a'), 'utf8'), 'original');
});

test('AU-15: background recovery honours the current scope, explicit stops, time and spend limits', () => {
  const mission = {
    ...state,
    startedAt: new Date().toISOString(),
    scope: outcomeScope(project),
    status: 'stopped',
    stopKind: 'waiting',
    waiting: [{ ticketId: ticket.id }],
    limits: { maxMinutes: 1, maxTokens: 1000 }
  };
  const allowed = (patch = {}, p = project, runs = []) => recoveryAllowed({ ...mission, ...patch }, p, ticket.id, runs);
  assert.equal(allowed(), true);
  for (const patch of [{ stopKind: 'stopped' }, { waiting: [] }, { stopKind: 'failed' }, { startedAt: '2020-01-01' }])
    assert.equal(allowed(patch), false);
  assert.equal(allowed({}, { ...project, isolation: 'shared' }), false);
  assert.equal(allowed({}, { ...project, autonomy: 'L3' }), false);
  assert.equal(
    allowed({}, project, [{ ticketId: ticket.id, startedAt: mission.startedAt, usage: { inputTokens: 1000 } }]),
    false
  );
});

test('AU-18: command discrepancies permit a single isolated evidence repair, never acceptance', () => {
  const mismatch = {
    ...run,
    failureKind: 'command_mismatch',
    claimCheck: { passed: false, mismatches: [{}] },
    rejectedResult: { outcome: 'completed' }
  };
  assert.equal(repairableTicket(state, project, ticket, job, [mismatch]).reason, 'command_mismatch');
  for (const change of [
    { allowEdits: false },
    { claimCheck: { passed: false } },
    { rejectedResult: { outcome: 'blocked' } },
    { status: 'interrupted' }
  ])
    assert.equal(repairableTicket(state, project, ticket, job, [{ ...mismatch, ...change }]), null);
});
test('AU-23: one checked native assertion may return to its editable worker, never an unknown launch failure', () => {
  const blocker = {
    runId: 'producer',
    revision: 1,
    phaseId: 'b',
    reason: 'Verify build 8',
    owner: 'peyton',
    kind: 'capability_unavailable'
  };
  const item = { ...ticket, executionBlocker: blocker };
  const producer = { ...run, id: 'producer', status: 'succeeded', failureKind: undefined };
  const failure = name => ({
    kind: 'native-smoke',
    passed: false,
    assertionReport: true,
    exitCode: 1,
    nativeBuild: '8',
    details: [{ name, passed: false }],
    error: 'Native smoke failed: the app reported: ' + name
  });
  const check = failure('Preview shows the heading');
  const repair = (patch = {}, extra = []) =>
    repairableTicket(state, project, item, job, [
      producer,
      {
        ...run,
        type: 'verification',
        recoveryOf: 'producer',
        failureKind: 'native_assertion',
        report: {
          passed: false,
          checks: [{ kind: 'worker-build', runId: 'producer', passed: true }, { ...check, ...patch }, ...extra]
        }
      }
    ]);
  assert.equal(repair()?.reason, 'native_assertion');
  for (const patch of [
    { assertionReport: false },
    { exitCode: null },
    { exitCode: 0 },
    { exitCode: 127 },
    { nativeBuild: '9' },
    { details: [] },
    failure('Permission denied'),
    failure('Fixture timed out')
  ])
    assert.equal(repair(patch), null);
  assert.equal(repair({}, [{ kind: 'setup', passed: false }]), null);
});

test('AU-28 scoped L4 tests only the two selected completed copies together and holds the failed combination', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-ci-'))),
    path = join(dir, 'project'),
    dataDir = join(dir, 'workspace');
  await mkdir(path);
  const names = ['a', 'b', 'c'];
  for (const file of names) await writeFile(join(path, file), '0');
  const common = 'before\nunchanged\nafter\n';
  await writeFile(join(path, 'shared'), common);
  const calls = [];
  const app = createApp({
    dataDir,
    checkCodex: async () => ({ available: false }),
    connectionOptions: { env: {} },
    getModels: async () => [],
    verificationOptions: {
      commandImpl: async (_, { root }) => {
        const pair = (await Promise.all(names.map(n => readFile(join(root, n), 'utf8')))).join('');
        if (pair === '110') assert.equal(await readFile(join(root, 'shared'), 'utf8'), 'A\nunchanged\nB\n');
        calls.push(pair);
        return pair === '110'
          ? { passed: false, exitCode: 1, log: 'AssertionError: 1 failed', error: 'AssertionError' }
          : { passed: true, exitCode: 0, log: '1 test' };
      }
    }
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/';
  const { csrf } = await (await fetch(base + 'state')).json();
  const post = async (route, body) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const value = await res.json();
    assert.equal(res.status, 200, value.error);
    return value;
  };
  const p = await post('projects', {
    name: 'Combined',
    workspace: 'work',
    path,
    isolation: 'ticket',
    integration: true,
    autonomy: 'L4',
    folderAccess: 'read-write',
    testProfile: { version: 1, sources: names, commands: [{ name: 'Combine', kind: 'test', argv: ['test'] }] }
  });
  for (const name of names) {
    const item = app.store.newTicket(p, { title: name });
    const copy = await createWorkspace({ folder: path, dataDir, projectId: p.id, ticketId: item.id });
    await writeFile(join(copy.path, name), '1');
    await writeFile(
      join(copy.path, 'shared'),
      name === 'a' ? common.replace('before', 'A') : common.replace('after', name.toUpperCase())
    );
    app.store.put('tickets', {
      ...item,
      status: 'review',
      phases: item.phases.map(p => ({ ...p, status: 'completed' })),
      workCopy: { ...copy, status: 'active', folder: path }
    });
  }
  const route = 'projects/' + p.id + '/autopilot';
  const { rows, plan } = await (await fetch(base + route)).json();
  const selection = rows
    .filter(r => r.title !== 'c')
    .map(r => ({ ticketId: r.ticketId, queueVersion: r.queueVersion }));
  assert.equal(selection.length, 2);
  await post(route, { action: 'start', plan, selection });
  const mission = () => app.store.get('local_settings', 'autopilot:' + p.id);
  for (let i = 0; i < 500 && mission().status === 'running'; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(mission().overlap.resolved, 1);
  assert.equal(app.store.get('local_settings', 'combined:' + p.id).resolution.files[0].outcome, 'merged');
  assert.equal(await readFile(join(path, 'shared'), 'utf8'), common);
  assert.equal(mission().stopKind, 'waiting', JSON.stringify(mission().checks));
  assert.equal(mission().checks.filter(c => c.ticketIds?.length === 2 && c.status === 'failed').length, 1);
  assert.ok(mission().waiting.some(w => w.title === 'Combined build'));
  assert.equal(calls.filter(s => s === '110').length, 1);
  assert.ok(calls.every(s => ['100', '010', '110'].includes(s)));
  assert.equal(app.store.all('tickets').filter(t => t.status === 'review').length, 3);
  assert.equal(await readFile(join(path, 'a'), 'utf8'), '0');
});

test('AU-31 scoped L4 compares, repairs once and tests exactly the selected draft via the API', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-repair-api-'))),
    path = join(dir, 'project'),
    dataDir = join(dir, 'data');
  await mkdir(path);
  const source = n => 'def total(value):\n    return ' + n + '\n';
  await writeFile(join(path, 'total.py'), source('value'));
  const calls = [],
    checks = [];
  const app = createApp({
    dataDir,
    checkCodex: async () => ({ available: true }),
    connectionOptions: { env: {} },
    getModels: async () => [],
    workers: {
      codex: async request => {
        const data = JSON.parse(request.prompt.split('\n').at(-1));
        calls.push(data);
        request.onEvent({ type: 'usage', usage: { input_tokens: 70, output_tokens: 30 } });
        return { status: 'proposed', edits: [{ id: data.files[0].slots[0].id, code: '    return value * 2 + 5\n' }] };
      }
    },
    verificationOptions: {
      commandImpl: async (_, { root }) => {
        checks.push(await readFile(join(root, 'total.py'), 'utf8'));
        return { passed: true, exitCode: 0, log: '2 passed' };
      }
    }
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const api = 'http://127.0.0.1:' + app.server.address().port + '/api/';
  const { csrf } = await (await fetch(api + 'state')).json();
  const post = async (path, body) => {
    const response = await fetch(api + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data;
  };
  const p = await post('projects', {
    name: 'Merge',
    workspace: 'personal',
    path,
    isolation: 'ticket',
    integration: true,
    autonomy: 'L4',
    folderAccess: 'read-write',
    testProfile: { version: 1, sources: ['total.py'], commands: [{ name: 'Acceptance', kind: 'test', argv: ['test'] }] }
  });
  for (const expr of ['value * 2', 'value + 5', 'unselected']) {
    const item = app.store.newTicket(p, { title: expr });
    const copy = await createWorkspace({ folder: path, dataDir, projectId: p.id, ticketId: item.id });
    await writeFile(join(copy.path, 'total.py'), source(expr));
    app.store.put('tickets', {
      ...item,
      status: 'review',
      phases: item.phases.map(ph => ({
        ...ph,
        status: 'completed',
        assignment: { provider: 'codex', model: 'fixture', effort: 'medium' }
      })),
      workCopy: { ...copy, status: 'active', folder: path }
    });
  }
  const route = 'projects/' + p.id + '/autopilot';
  const { rows, plan } = await (await fetch(api + route)).json();
  const selection = rows
    .filter(r => r.title !== 'unselected')
    .map(r => ({ ticketId: r.ticketId, queueVersion: r.queueVersion }));
  await post(route, { action: 'start', plan, selection, modelRepair: true, maxMinutes: 2, maxTokens: 100000 });
  const mission = () => app.store.get('local_settings', 'autopilot:' + p.id);
  for (let i = 0; i < 500 && mission().status === 'running'; i++) await new Promise(r => setTimeout(r, 20));
  const repair = mission().conflictRepair;
  assert.equal(repair.status, 'draft', JSON.stringify(repair));
  assert.equal(repair.tokens, 100);
  assert.equal(calls.length, 1);
  assert.ok(!JSON.stringify(calls).includes('unselected'));
  const group = app.store.get('local_settings', 'combined:' + p.id);
  assert.ok(group.passed, group.message);
  assert.equal(group.draft, repair.draft);
  assert.equal(checks.at(-1), source('value * 2 + 5'));
  assert.equal(checks.length, 3);
  assert.equal(await readFile(join(path, 'total.py'), 'utf8'), source('value'));
  const url = api + 'projects/' + p.id + '/conflict-drafts/';
  const draft = await (await fetch(url + repair.draft)).json();
  assert.equal(draft.fingerprint, group.fingerprint);
  assert.equal((await fetch(url + '0'.repeat(64))).status, 404);
  assert.equal(app.store.all('tickets').filter(t => t.status === 'review').length, 3);
});

test('AU-49: signing integration in an older queue does not change requirements or permit shared failures', () => {
  const p = { ...project, integration: true };
  for (const signature of [
    planSignature(ticket, project),
    planSignature(ticket, { ...p, integration: false }, { priorIntegration: true }),
    planSignature(ticket, p, { priorIntegration: true })
  ]) {
    assert(planUnchanged({ ...job, signature }, ticket, p));
    assert(!planUnchanged({ ...job, signature }, { ...ticket, requirements: 'different' }, p));
    assert(!planUnchanged({ ...job, signature }, ticket, { ...p, folderAccess: null }));
  }
  const blocked = { ...ticket, executionBlocker: { runId: 'old', owner: 'peyton', revision: 1, phaseId: 'b' } };
  const refusal = {
    ...run,
    type: 'verification',
    recoveryOf: 'old',
    failureKind: undefined,
    report: {
      passed: false,
      checks: [
        {
          kind: 'setup',
          passed: false,
          error: 'Cannot reproduce the exact requested build from current checked files. No rebuild was attempted.'
        }
      ]
    }
  };
  assert(containedFailure(refusal, blocked, p));
  assert(!containedFailure(refusal, blocked, { ...p, isolation: 'shared' }));
  assert(!containedFailure({ ...refusal, context: {} }, blocked, p));
  assert(!containedFailure({ ...refusal, revision: 2 }, blocked, p));
  refusal.report.checks[0].error = 'No permission';
  assert(!containedFailure(refusal, blocked, p));
});

for (const approve of [true, false])
  test('AU-50: full mission backfills checks and missing review, approval ' + approve, async t => {
    const reviews = [];
    const { app, p, item, post, path, copy } = await candidateFixture(t, r => {
      reviews.push(r);
      return {
        verdict: approve ? 'approve' : 'changes_requested',
        summary: 'Reviewed',
        criteria: approve
          ? [{ id: 'AC1', status: 'met', evidence: 'app.js:1' }]
          : [{ id: 'one', status: 'not_met', evidence: 'Missing test' }],
        findings: []
      };
    });
    const current = app.store.get('tickets', item.id);
    current.phases = [
      { id: 'build', name: 'Build', status: 'completed', evidence: 'Saved' },
      { id: 'test', name: 'Automated verification', status: 'completed', evidence: 'Old' }
    ];
    app.store.put('tickets', current);
    const completed = {
      ...job,
      id: 'earlier',
      ticketId: item.id,
      projectId: p.id,
      status: 'completed',
      waitingOn: null,
      signature: planSignature(current, p)
    };
    app.store.put('queue', completed);
    app.store.put('runs', {
      ...run,
      ...(await savedChange(path, copy.path)),
      ticketId: item.id,
      projectId: p.id,
      phaseId: 'build',
      provider: 'codex',
      queueId: completed.id,
      status: 'succeeded',
      failureKind: null,
      claimCheck: { passed: true },
      context: { project: { ...p, path: copy.path, projectFolder: path }, ticket: current },
      result: { outcome: 'blocked', evidence: { filesChanged: ['a'] } }
    });
    const route = 'projects/' + p.id + '/autopilot';
    const mission = () => app.store.get('local_settings', 'autopilot:' + p.id);
    const wait = async () => {
      for (let i = 0; i < 500 && mission().status === 'running'; i++) await new Promise(r => setTimeout(r, 15));
    };
    await post(route, { action: 'start', localWorkers: true, subscriptionOnly: true, maxTokens: 50000 });
    await wait();
    const result = app.store.get('tickets', item.id);
    assert.equal(mission().reviewRoutes.length, 1, JSON.stringify(mission().checks));
    assert.equal(reviews.length, 1, mission().stopReason);
    assert.equal(reviews[0].allowEdits, false);
    assert.equal(reviews[0].context.project.localWorkers, true);
    assert.deepEqual(reviews[0].context.project.permissions, []);
    assert.equal(mission().limits.subscriptionOnly, true);
    assert.equal(await readFile(join(path, 'a'), 'utf8'), 'original');
    if (approve) {
      assert.equal(result.status, 'review');
      assert.equal(result.verified?.buildRunId, app.store.all('runs').find(r => r.type === 'execute').id);
      assert.equal(result.verified?.reviewRunId, reviews[0].id);
      assert.equal(mission().checks.filter(c => c.ticketId === item.id && c.status === 'passed').length, 2);
    } else {
      assert.equal(result.verified, undefined);
      assert.equal(result.phases[1].status, 'pending');
      assert.equal(result.phases[1].evidence, '');
    }
  });

test('AU-51 park only outstanding live observations and keep mixed code findings actionable', () => {
  const item = { acceptance: 'Real service check with owner sign-in.' };
  const finding = {
    severity: 'blocker',
    breaks: 'AC3',
    issue: 'The required live service check is outstanding.',
    fix: 'Record the live check with the owner.'
  };
  const review = { verdict: 'changes_requested', criteria: [{ id: 'AC3', status: 'not_met' }], findings: [finding] };
  assert(observationOnly(item, review));
  assert(!observationOnly({}, review));
  assert(!observationOnly(item, { ...review, findings: [finding, { ...finding, fix: 'Implement the live check.' }] }));
  assert(!observationOnly(item, { ...review, criteria: [...review.criteria, { id: 'AC4', status: 'not_met' }] }));
});

test('AU-51 retry estimates count prior calls, preserve remaining checks and respect revision and phase', () => {
  const mission = { ...state, status: 'running', limits: { maxTokens: 5000 } };
  const calls = [
    { ...run, type: 'review', usage: { inputTokens: 1100, outputTokens: 20 } },
    { ...run, usage: { inputTokens: 3000, outputTokens: 80 } }
  ];
  assert.match(retryBudgetHold(mission, calls, ticket, 'b', 'execute'), /3,080.*800/);
  assert.equal(retryBudgetHold(mission, calls, ticket, 'b', 'verification'), '');
  assert.equal(retryBudgetHold(mission, calls, ticket, 'c', 'execute'), '');
  assert.equal(retryBudgetHold(mission, calls, { ...ticket, revision: 2 }, 'b', 'execute'), '');
  assert.equal(retryBudgetHold({ ...mission, limits: { maxTokens: 8000 } }, calls, ticket, 'b', 'execute'), '');
});

test('AU-51 full local mission parks a live-only review and checks the independent candidate', async t => {
  const reviews = [];
  const { app, p, item, post, path, copy } = await candidateFixture(t, r => {
    reviews.push(r.ticketId);
    const live = r.ticketId === item.id;
    return {
      verdict: live ? 'changes_requested' : 'approve',
      summary: 'Reviewed',
      criteria: live
        ? [{ id: 'AC3', status: 'not_met', evidence: 'Pending' }]
        : [{ id: 'AC1', status: 'met', evidence: 'app.js:1' }],
      findings: live
        ? [
            {
              severity: 'blocker',
              breaks: 'AC3',
              issue: 'The live service check is missing.',
              fix: 'Record the live check with the owner.',
              file: 'a',
              line: 1
            }
          ]
        : []
    };
  });
  const other = app.store.newTicket(p, { title: 'Second' });
  const dataDir = join(path, '..', 'workspace');
  const second = await createWorkspace({ folder: path, dataDir, projectId: p.id, ticketId: other.id });
  await writeFile(join(second.path, 'a'), 'another change');
  for (const [t, workspace] of [
    [item, copy],
    [other, second]
  ]) {
    const current = {
      ...t,
      status: 'review',
      acceptance: 'Real service check with owner sign-in.',
      workCopy: { ...workspace, status: 'active', folder: path },
      phases: [{ id: 'build', name: 'Build', status: 'completed', evidence: 'Saved' }]
    };
    app.store.put('tickets', current);
    const completed = {
      ...job,
      id: 'earlier-' + t.id,
      ticketId: t.id,
      projectId: p.id,
      status: 'completed',
      waitingOn: null,
      signature: planSignature(current, p)
    };
    app.store.put('queue', completed);
    app.store.put('runs', {
      ...run,
      ...(await savedChange(path, workspace.path)),
      ticketId: t.id,
      projectId: p.id,
      phaseId: 'build',
      provider: 'codex',
      queueId: completed.id,
      status: 'succeeded',
      failureKind: null,
      claimCheck: { passed: true },
      context: { project: { ...p, path: workspace.path, projectFolder: path }, ticket: current },
      result: { outcome: 'blocked', evidence: { filesChanged: ['a'] } }
    });
  }
  const m = await post('projects/' + p.id + '/autopilot', {
    action: 'start',
    localWorkers: true,
    subscriptionOnly: true
  });
  const mission = () => app.store.get('local_settings', 'autopilot:' + p.id);
  for (let i = 0; i < 800 && mission().status === 'running'; i++) await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(reviews, [item.id, other.id], mission().stopReason);
  assert(!app.store.all('runs').some(r => r.type === 'execute' && r.startedAt >= m.startedAt));
  assert.equal(mission().stopKind, 'waiting');
  assert(mission().waiting.some(w => w.ticketId === item.id && w.reason.includes('live check')));
  assert.equal(app.store.get('tickets', item.id).verified, undefined);
  assert(app.store.get('tickets', other.id).verified);
});

test('Stop interrupts integration inside maintenance without saving a late result', { timeout: 10000 }, async t => {
  let started;
  const ready = new Promise(r => {
    started = r;
  });
  const { app, p, post, calls } = await candidateFixture(
    t,
    null,
    signal =>
      new Promise(resolve => {
        started(signal);
        signal.addEventListener('abort', () => resolve({ passed: false, exitCode: 1, log: '', error: 'stopped' }), {
          once: true
        });
      })
  );
  const route = 'projects/' + p.id + '/autopilot';
  await post(route, { action: 'start' });
  const signal = await ready;
  const busy = async () =>
    (await (await fetch('http://127.0.0.1:' + app.server.address().port + '/api/state')).json()).maintenance;
  assert.equal(await busy(), true);
  const state = await post(route, { action: 'stop' });
  assert.equal(state.stopKind, 'stopped');
  assert.equal(signal.aborted, true);
  for (let i = 0; i < 100 && (await busy()); i++) await new Promise(r => setTimeout(r, 15));
  assert.equal(await busy(), false);
  assert.equal(app.store.get('local_settings', 'autopilot:' + p.id).checks.at(-1).status, 'interrupted');
  assert.equal(
    app.store.all('local_settings').some(s => s.id === 'delivery:' + p.id),
    false
  );
  assert.deepEqual(calls, ['candidate']);
});

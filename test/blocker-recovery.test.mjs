import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { collectEvidence, evidenceNeeds, planEvidence, digest } from '../lib/blocker-plan.mjs';
import { localVerifiers } from '../lib/recovery-host.mjs';
import { auditProof, comparisonProof } from '../lib/recovery-tools.mjs';
import { createApp } from '../server.mjs';
import { nextStep } from '../public/next-step.js';
import { missionForm, autopilotBanner } from '../public/autonomy.js';

const sha = s => createHash('sha256').update(s).digest('hex');
const blocker = {
  owner: 'peyton',
  kind: 'capability_unavailable',
  revision: 1,
  phaseId: 'phase',
  runId: 'request',
  reason: 'Missing cross-build verification of state persistence.',
  nextAction:
    'Preserve build 40. Compare the next signed builds and audit logs and preferences for secrets. Do not retry sign-in.'
};
const controls = [
  ['first', 'write', 0, 0],
  ['second', 'read', 0, 0],
  ['control', 'read', 1, -1]
].map(([id, op, exit, value]) => ({ id, op, exit, allowed: [[exit ? 'denied' : 'ok', value]] }));
const comparison = () => ({
  first: { build: '41', cdhash: 'a'.repeat(40) },
  successor: { build: '42', cdhash: 'b'.repeat(40) },
  passed: true,
  probes: Object.fromEntries(
    controls.map(c => [
      c.id,
      { passed: true, exitCode: c.exit, output: { op: c.op, status: c.allowed[0][0], osstatus: c.allowed[0][1] } }
    ])
  )
});
const counts = () => ({ files: 3, missing: 0, candidates: 0, symlinksSkipped: 0, readErrors: 0 });
const audit = () => ({ logs: counts(), preferences: counts() });
test('recovery requires two distinct builds, positive observations and a denied control', () => {
  assert.deepEqual(evidenceNeeds(blocker), ['transition', 'audit']);
  assert.equal(comparisonProof(comparison(), '40', controls).status, 'passed');
  for (const change of [
    r => (r.successor.build = '43'),
    r => (r.first.cdhash = r.successor.cdhash),
    r => (r.probes.control.output.osstatus = 0),
    r => (r.probes.second.passed = false),
    r => (r.probes.first.exitCode = 2),
    r => delete r.probes.control
  ]) {
    const r = comparison();
    change(r);
    assert.equal(comparisonProof(r, '40', controls).status, 'failed');
  }
  const logs = { ...counts(), private: 'never retain' };
  const ok = auditProof({ logs }, ['logs']);
  assert.equal(ok.status, 'passed');
  assert(!JSON.stringify(ok).includes('never retain'));
  for (const prop of ['candidates', 'missing', 'symlinksSkipped', 'readErrors'])
    assert.equal(auditProof({ logs: { ...logs, [prop]: 1 } }, ['logs']).status, 'failed');
  assert.equal(auditProof({ logs }, ['logs', 'preferences']).status, 'failed');
});
test('plans by prerequisites, falls back on unavailability and never shops around a failed assertion', async () => {
  const step = (id, proves, requires, status = 'passed') => ({ id, proves, requires, run: async () => ({ status }) });
  const tools = [
    step('primary', 'proof', ['snapshot'], 'unavailable'),
    step('backup', 'proof', ['snapshot']),
    step('base', 'snapshot', [])
  ];
  const r = await collectEvidence(['proof'], tools, [], () => {});
  assert.deepEqual(
    r.attempts.map(a => a.id),
    ['base', 'primary', 'backup']
  );
  assert(r.passed);
  const learned = await collectEvidence(['proof'], tools, ['backup'], () => {});
  assert.deepEqual(
    learned.attempts.map(a => a.id),
    ['base', 'backup']
  );
  tools[0] = step('primary', 'proof', ['snapshot'], 'failed');
  const bad = await collectEvidence(['proof'], tools, [], () => {});
  assert(!bad.passed);
  assert.equal(bad.attempts.length, 2);
  assert.deepEqual(planEvidence(['a'], [step('x', 'a', ['b']), step('y', 'b', ['a'])]).steps, []);
});
async function temp(t, cleanup = true) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'recovery-test-')));
  if (cleanup) t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
test('local verifier consumes a pinned permit once and rejects changed executable bytes', async t => {
  const dir = await temp(t),
    file = join(dir, 'permit'),
    script = 'echo ' + JSON.stringify(JSON.stringify(audit())) + '\n';
  await writeFile(join(dir, 'audit.sh'), script);
  const manifest = JSON.stringify({
    root: dir,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    files: { 'audit.sh': sha(script) },
    tools: [
      { method: 'local', fact: 'audit', script: 'audit.sh' },
      { method: 'second', fact: 'audit', script: 'audit.sh' }
    ]
  });
  await writeFile(file, manifest, { mode: 0o600 });
  await assert.rejects(localVerifiers(file, 'wrong'));
  const grants = await localVerifiers(file, sha(manifest)),
    signal = new AbortController().signal;
  assert.deepEqual(await grants[0].execute(signal), audit());
  assert.equal((await localVerifiers(file, sha(manifest)))[0].available(), false);
  await writeFile(join(dir, 'audit.sh'), 'exit 0');
  await assert.rejects(grants[1].execute(signal));
  assert.equal(grants[1].available(), false);
});
async function fixture(t, scenario) {
  const dir = await temp(t, false),
    path = join(dir, 'work'),
    root = join(dir, '.peyton-tickets', 'work', 'target');
  await mkdir(root, { recursive: true });
  await mkdir(path);
  await writeFile(join(root, 'source'), 'test');
  const key = digest([['source', sha('test')]]);
  const identitySha1 = 'a'.repeat(40);
  const project = {
    id: 'p',
    workspace: 'personal',
    name: 'Synthetic viewer',
    path,
    autonomy: 'L4',
    isolation: 'ticket',
    folderAccess: { mode: 'read-write', path },
    signing: { projectPath: path, status: 'approved', identitySha1, bundle: 'Viewer.app' },
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['source'],
      targets: ['source'],
      native: { executable: 'source' }
    },
    updatedAt: 'v1'
  };
  const ticket = {
    id: 'target',
    title: 'Persistence across versions',
    revision: 1,
    projectId: 'p',
    workspace: 'personal',
    status: 'ready',
    condition: 'blocked',
    requirements: 'Keep settings',
    acceptance: 'Owner must verify separately.',
    executionBlocker: blocker,
    workCopy: { status: 'active', folder: path, mode: 'ticket', path: root },
    phases: [{ id: 'phase', name: 'Verify', status: 'pending', assignment: { provider: 'codex' } }],
    dependencies: [],
    questions: [],
    notes: [],
    updatedAt: 't1'
  };
  const calls = [];
  const grant = {
    projectId: 'p',
    ticketId: 'target',
    revision: 1,
    root,
    build: '40',
    source: key,
    targets: key,
    runId: 'request',
    identitySha1,
    available: () => true,
    method: 'fixture'
  };
  const recoveryGrants = [
    {
      ...grant,
      fact: 'transition',
      controls,
      execute: async signal => {
        calls.push('compare');
        if (scenario === 'changed') await writeFile(join(root, 'source'), 'new');
        if (scenario === 'slow') await new Promise(r => signal.addEventListener('abort', r, { once: true }));
        return comparison();
      }
    },
    {
      ...grant,
      fact: 'audit',
      locations: ['logs', 'preferences'],
      execute: async () => {
        calls.push('audit');
        return audit();
      }
    }
  ];
  if (scenario === 'missing') recoveryGrants.pop();
  const app = createApp({
    dataDir: join(dir, 'data'),
    connectionOptions: { env: {} },
    workers: {
      codex: async () => {
        throw Error('no worker');
      }
    },
    recoveryGrants
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const { store } = app;
  store.put('projects', project);
  store.put('tickets', ticket);
  store.put('tickets', {
    ...ticket,
    id: 'other',
    title: 'Depends on proof',
    status: 'inbox',
    executionBlocker: null,
    workCopy: null,
    dependencies: ['target']
  });
  store.put('queue', {
    id: 'hold',
    projectId: 'p',
    ticketId: 'target',
    mode: 'continue',
    accessMode: 'inherit',
    waitingOn: 'external',
    reason: 'The ticket plan or project context changed. Review it and resume explicitly.',
    status: 'paused',
    updatedAt: 'v1',
    runIds: []
  });
  const common = {
    projectId: 'p',
    workspace: 'personal',
    ticketId: 'target',
    revision: 1,
    phaseId: 'phase',
    status: 'succeeded',
    context: { project: { ...project, path: root, signing: { ...project.signing, projectPath: root } } }
  };
  store.put('runs', { ...common, id: 'request', type: 'execute', result: { outcome: 'blocked', blocker } });
  store.put('runs', {
    ...common,
    id: 'checked',
    type: 'verification',
    report: {
      passed: true,
      source: { sha256: key },
      targets: { sha256: key },
      checks: [
        { kind: 'native-smoke', passed: true, nativeBuild: '40' },
        { kind: 'code-signing', passed: true, identitySha1, bundle: 'Viewer.app' }
      ]
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/',
    url = base + 'projects/p/autopilot';
  const data = await (await fetch(base + 'state')).json();
  const readiness = await (await fetch(url)).json();
  assert.equal(readiness.investigations?.[0]?.impact, 1, JSON.stringify(readiness).slice(0, 200));
  assert.match(String(missionForm(project, data, readiness)), /highest-impact/);
  assert.equal(
    nextStep(ticket, { ...data, projects: [{ ...project, signing: { bundle: 'Viewer.app' } }] }).owner,
    'peyton'
  );
  const post = body =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': data.csrf },
      body: JSON.stringify(body)
    });
  const request = {
    action: 'start',
    plan: readiness.plan,
    recoveryKey: readiness.investigations[0].key,
    maxMinutes: 1,
    maxTokens: 1000
  };
  assert.equal((await post({ ...request, recoveryKey: 'stale' })).status, 409);
  if (scenario === 'automatic') {
    delete request.recoveryKey;
    request.selection = [
      { ticketId: ticket.id, queueVersion: readiness.rows.find(r => r.ticketId === ticket.id).queueVersion }
    ];
  }
  const response = await post(request);
  assert.equal(response.status, 200, await response.text());
  const current = () => store.get('local_settings', 'autopilot:p');
  for (let i = 0; i < 200 && current().status === 'running'; i++) {
    if (scenario === 'slow' && calls.length) await post({ action: 'stop' });
    await wait(10);
  }
  const result = current();
  assert.notEqual(result.status, 'running');
  assert.equal(store.get('queue', 'hold').status, 'paused');
  assert.equal(store.get('tickets', 'target').phases[0].status, 'pending');
  assert.equal(store.all('runs').length, 2);
  return { result, store, calls, project };
}
for (const scenario of ['success', 'automatic', 'missing', 'changed', 'slow'])
  test('L4 scoped recovery · ' + scenario, async t => {
    const { result, store, calls, project } = await fixture(t, scenario);
    if (scenario === 'automatic') {
      assert.deepEqual(calls, ['compare', 'audit']);
      assert(result.investigations[0].resolved);
      assert.equal(result.waiting[0].on, 'owner');
      assert(!store.get('tickets', 'target').executionBlocker);
    } else if (scenario === 'success') {
      assert.deepEqual(calls, ['compare', 'audit']);
      assert(result.recovery.resolved);
      assert.equal(result.report.tokens, 0);
      assert(!store.get('tickets', 'target').executionBlocker);
      assert.match(String(autopilotBanner(project, { autopilot: [result] })), /Technical evidence verified/);
      const memory = store.get('local_settings', 'recovery-methods:personal');
      assert(!JSON.stringify(memory).includes('target'));
    } else {
      assert(store.get('tickets', 'target').executionBlocker);
      assert.equal(result.status, 'stopped');
      assert.deepEqual(calls, ['compare']);
      if (scenario === 'missing') assert.deepEqual(result.recovery.outstanding, ['audit']);
    }
  });
test('a different domain can register observations without exposing result values', async () => {
  const { observationProof } = await import('../lib/recovery-tools.mjs');
  const expected = { frames: 12, clipped: false };
  assert.deepEqual(observationProof({ observations: expected }, expected), {
    status: 'passed',
    evidence: { matched: 2 }
  });
  for (const observations of [
    { frames: 12 },
    { frames: 12, clipped: true },
    { frames: 12, clipped: false, secret: 'ignored' }
  ]) {
    assert.equal(observationProof({ observations }, expected).status, 'failed');
  }
  assert.equal(observationProof({ observations: { passed: true } }, { passed: true }).status, 'failed');
});
test('an unavailable branch cannot cause unnecessary host work or a stale access request', () => {
  const tools = [
    { id: 'one', proves: 'ok', requires: ['expensive', 'absent'] },
    { id: 'two', proves: 'ok', requires: [] },
    { id: 'costly', proves: 'expensive', requires: [] }
  ];
  assert.deepEqual(planEvidence(['ok'], tools), { steps: [tools[1]], missing: [] });
});

test('AU-44: repeat permits survive restart only after valid proof and stop at the reviewed limit', async t => {
  const dir = await temp(t),
    file = join(dir, 'permit'),
    script = 'echo ' + JSON.stringify(JSON.stringify(audit())) + '\n';
  await writeFile(join(dir, 'audit.sh'), script);
  const load = async maxUses => {
    const manifest = JSON.stringify({
      root: dir,
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      files: { 'audit.sh': sha(script) },
      tools: [{ method: 'local', fact: 'audit', script: 'audit.sh', maxUses }]
    });
    await writeFile(file, manifest, { mode: 0o600 });
    const read = async () => (await localVerifiers(file, sha(manifest)))[0];
    return { grant: await read(), read };
  };
  for (const invalid of [0, 9, false, 1.5]) await assert.rejects(load(invalid));
  const { grant, read } = await load(2),
    signal = new AbortController().signal;
  const validate = result => auditProof(result, ['logs', 'preferences']);
  await grant.execute(signal, validate);
  const next = await read();
  assert(next.available());
  await next.execute(signal, validate);
  assert.equal((await read()).available(), false);
  const failed = await load(3);
  await failed.grant.execute(signal, result => auditProof(result, ['different']));
  assert.equal((await failed.read()).available(), false);
  const revoked = await load(4);
  await writeFile(file, '{}');
  await assert.rejects(revoked.grant.execute(signal, validate));
});

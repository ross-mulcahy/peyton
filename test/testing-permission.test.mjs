import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  connectorFrame,
  connectorPolicy,
  connectorPermission,
  appConnectorCheck,
  appConnectorProtocol
} from '../lib/app-connector.mjs';
import {
  boundaryKey,
  reserveLaunch,
  reserveTestingUse,
  testingPolicy,
  setTestingPolicy,
  testingScope
} from '../lib/testing-permission.mjs';
import { boundaryChecks, boundaryResult } from '../lib/connector-boundary.mjs';
import { workspacePaths } from '../lib/ticket-workspace.mjs';

import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
function fixture(path = '/mock/Reader') {
  const p = {
    id: 'p',
    workspace: 'personal',
    path,
    autonomy: 'L4',
    integration: true,
    isolation: 'ticket',
    folderAccess: { mode: 'read-write', path },
    testProfile: { enabled: true },
    signing: {
      approvedBy: 'owner',
      status: 'approved',
      projectPath: path,
      bundle: 'build/Peyton Mail.app',
      identitySha1: 'A'.repeat(40)
    }
  };
  const id = randomUUID(),
    t = {
      id,
      revision: 1,
      projectId: p.id,
      workspace: p.workspace,
      status: 'ready',
      workCopy: { status: 'active', folder: p.path, path: workspacePaths('', p.id, id, p.path).tree },
      appConnector: { status: 'passed', grantId: 'g', revision: 1 }
    };
  const policy = connectorPolicy(p, id);
  p.permissions = [
    {
      ...connectorPermission,
      approvedBy: 'owner',
      status: 'approved',
      projectId: p.id,
      projectPath: p.path,
      appConnector: policy,
      id: 'g'
    }
  ];
  const settings = new Map();
  const store = {
    all: () => [...settings.values()],
    get: (table, id) => (table === 'projects' ? p : table === 'tickets' ? t : settings.get(id)),
    atomic: f => f(),
    put: (_, s) => {
      settings.set(s.id, s);
      return s;
    }
  };
  const app = { store, autopilot: { status: () => null }, hasActive: () => false };
  function build(i) {
    const c = {
      id: 'working-copy:' + id,
      projectId: p.id,
      plan: { ticketId: id, revision: 1 },
      reviewRunId: 'review' + i,
      checkpoint: { sha: 'sha' + i },
      source: 'source' + i,
      preparation: {
        status: 'passed',
        sha: 'sha' + i,
        source: 'source' + i,
        appHash: 'app' + i,
        bundle: { build: String(i) },
        connectorFixture: true
      }
    };
    c.boundary = { key: boundaryKey(p, t, c), status: 'passed', missing: [], fixture: true, host: 8 };
    return store.put('local_settings', c);
  }
  const first = build(1);
  const inspect = c => testingPolicy(store, p, t, c);
  const approve = () =>
    setTestingPolicy(app, id, { enabled: true, approve: true, preview: inspect(first).preview, version: null });
  const frame = op => ({
    type: 'execute',
    id: op,
    name: 'attachment-' + op + '.bin',
    protocol: appConnectorProtocol,
    operation: policy.operation,
    selector: policy.selector,
    maxBytes: policy.maxBytes,
    root: t.workCopy.path,
    directory: t.workCopy.path + '/build/peyton-checks'
  });
  const launch = (copy, v, op) => reserveLaunch(store, p, t, copy, v, op);
  const send = (copy, v, op, account = 'a'.repeat(64), patch = {}) =>
    reserveTestingUse(store, p, t, copy, v, op, { ...frame(op), ...patch }, account);
  const success = (copy, v) => {
    const op = randomUUID();
    launch(copy, v, op);
    const row = send(copy, v, op);
    store.put('local_settings', { ...row, status: 'passed' });
  };
  return { p, t, first, store, app, approve, inspect, build, launch, send, success };
}
test('permission lasts at most 24 hours and covers three distinct builds with their own proof', () => {
  const { p, t, first, store, approve, build, inspect, success } = fixture();
  assert.equal(inspect(first).usable, false);
  const policy = approve();
  assert.equal(testingPolicy(store, p, t, first, Date.parse(policy.expiresAt)).usable, false);
  for (let i = 1; i <= 3; i++) {
    const copy = build(i);
    assert.equal(inspect(copy).usable, true);
    success(copy, policy.version);
    assert.equal(inspect(copy).usable, false);
    assert.equal(inspect(copy).remaining, 3 - i);
  }
  assert.equal(inspect(build(4)).usable, false);
});
test('revocation, drift and account switches stop reuse. Launch and dispatch are durable before any action', () => {
  const { p, t, first, app, store, approve, build, inspect, launch, send, success } = fixture();
  const { version } = approve();
  for (const altered of [
    { ...p, autonomy: 'L3' },
    { ...p, path: '/different' },
    { ...p, signing: null },
    { ...p, permissions: [] }
  ])
    assert.equal(testingPolicy(store, altered, t, first).usable, false);
  assert.equal(testingPolicy(store, p, { ...t, revision: 2 }, first).usable, false);
  assert.equal(inspect({ ...first, source: 'other' }).usable, false);
  assert.equal(inspect({ ...first, boundary: { ...first.boundary, missing: ['caller'] } }).usable, false);
  success(first, version);
  const copy = build(2),
    op = randomUUID();
  launch(copy, version, op);
  assert.equal(inspect(copy).usable, false);
  assert.throws(() => send(copy, version, op, 'b'.repeat(64)));
  assert.throws(() => send(copy, version, op, undefined, { directory: '/other' }));
  assert.equal(inspect(build(3)).usable, false);
  setTestingPolicy(app, t.id, { enabled: false, version });
  assert.throws(() => send(copy, version, op));
  assert.throws(() => approve());
});
test('unknown outcome cannot be repeated after restart or on a newer app', () => {
  const { first, approve, build, launch, send } = fixture();
  const { version } = approve(),
    op = randomUUID();
  launch(first, version, op);
  send(first, version, op);
  assert.throws(() => send(first, version, op));
  assert.throws(() => launch(build(2), version, randomUUID()));
});
test('signed app proof requires matching version and build, positive fixture, and every refusal. Old hello has no account binding', () => {
  const { p, t } = fixture(),
    scope = testingScope(p, t);
  const identity = { build: '1', version: '1.0.0' };
  const hello = {
    type: 'hello',
    protocol: appConnectorProtocol,
    bundleId: 'local.peyton.mail',
    mode: 'live',
    ...identity
  };
  assert.throws(() => connectorFrame(hello, true));
  assert.throws(() => connectorFrame({ ...hello, accountBinding: 'private' }, true));
  assert.throws(() => connectorFrame({ ...hello, accountBinding: 'a'.repeat(64) }));
  const report = {
    ...identity,
    format: 'peyton-native-smoke',
    passed: true,
    checks: [appConnectorCheck, ...Object.values(boundaryChecks)].map(name => ({ name, passed: true }))
  };
  assert.equal(boundaryResult(report, identity, scope).status, 'passed');
  for (const change of [
    { build: '0' },
    { passed: false },
    { checks: report.checks.slice(1) },
    { checks: report.checks.slice(0, -1) }
  ])
    assert.equal(boundaryResult({ ...report, ...change }, identity, scope).status, 'held');
});

test('fresh launch requires a finished unsent attempt, no output, no claim and identical evidence at dispatch', async ctx => {
  const { dir } = await temporaryWorkspace(ctx, 'peyton-launch-');
  const { app, store, p, t, first, approve, launch, send, inspect, build } = fixture(join(dir, 'Reader'));
  const output = join(t.workCopy.path, 'build', 'peyton-checks');
  await mkdir(output, { recursive: true });
  const { version } = approve(),
    op = randomUUID(),
    prior = launch(first, version, op);
  setTestingPolicy(app, t.id, { enabled: false, version });
  assert.equal(inspect(first).canRetry, false);
  const mission = {
    id: 'autopilot:' + p.id,
    projectId: p.id,
    level: 'L4',
    testingVersion: version,
    status: 'finished',
    ticketIds: [t.id],
    reconciliation: { ticketId: t.id },
    checks: [{ ticketId: t.id, status: 'held' }],
    report: { runs: 0 },
    startedAt: prior.at,
    finishedAt: prior.at
  };
  const put = v => store.put('local_settings', v);
  for (const change of [
    { status: 'stopped' },
    { ownerStopped: true },
    { testingVersion: 'changed' },
    { offlineRecovery: true }
  ]) {
    put({ ...mission, ...change });
    assert.equal(inspect(first).canRetry, false);
  }
  put(mission);
  for (const change of [
    { status: 'attempted' },
    { status: 'passed' },
    { account: 'present' },
    { boundary: 'changed' },
    { appHash: 'changed' }
  ]) {
    put({ ...prior, ...change });
    assert.equal(inspect(first).canRetry, false);
  }
  put(prior);
  const held = inspect(first);
  assert.equal(held.canRetry, true);
  const approval = { enabled: true, version: held.version, approve: true, retryLaunch: true, preview: held.preview };
  const file = join(output, 'attachment-' + op + '.bin'),
    claim = join(t.workCopy.path, '.peyton-consumed-' + op);
  for (const path of [file, claim]) {
    await writeFile(path, 'existing');
    assert.throws(() => setTestingPolicy(app, t.id, approval));
    await unlink(path);
  }
  assert.throws(() => setTestingPolicy(app, t.id, { ...approval, preview: 'stale' }));
  const one = setTestingPolicy(app, t.id, approval);
  assert.equal(inspect(build(2)).usable, false);
  const copy = build(1);
  assert.equal(testingPolicy(store, p, t, copy, Date.parse(one.expiresAt)).usable, false);
  const fresh = randomUUID();
  launch(copy, one.version, fresh);
  assert.throws(() => launch(copy, one.version, randomUUID()));
  assert.throws(() => send(copy, one.version, fresh, ''));
  await writeFile(claim, 'consumed');
  assert.throws(() => send(copy, one.version, fresh));
  const off = setTestingPolicy(app, t.id, { enabled: false, version: one.version });
  assert.equal(off.canRetry, false);
  assert.equal(store.get('local_settings', prior.id).status, 'launching');
});

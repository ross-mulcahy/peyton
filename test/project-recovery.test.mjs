import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createStore } from '../lib/store.mjs';
import { createSourceControl } from '../lib/source-control.mjs';
import { recoverProject, repairGroups, lastChange } from '../lib/project-recovery.mjs';
import { prepareBuild, reserveBuilds } from '../lib/build-sequence.mjs';
import { regressionGaps } from '../lib/quality.mjs';
import { checkBuildInbox } from '../lib/build-inbox.mjs';

async function fixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-recovery-test-');
  const dataDir = join(dir, 'data'),
    path = join(dir, 'notes');
  await mkdir(dataDir);
  await mkdir(path);
  const store = createStore(dataDir);
  cleanup.defer(() => store.close());
  const project = store.put('projects', {
    id: 'notes',
    name: 'Notebook',
    workspace: 'work',
    path,
    folderAccess: { mode: 'read-write', path },
    integration: true,
    autonomy: 'L4',
    isolation: 'ticket',
    testProfile: {
      enabled: true,
      version: 1,
      sources: ['qa_probe.py'],
      commands: [{ name: 'Unit checks', kind: 'test', argv: ['/usr/bin/true'] }]
    }
  });
  const app = {
    dataDir,
    store,
    projectPath: async x => x,
    maintain: fn => fn(),
    queue: { current: () => null },
    hasActive: () => false,
    verificationOptions: {
      buildStore: store,
      commandImpl: async () => ({ passed: true, exitCode: 0, log: 'Ran 1 test in 0.1s\nOK', error: '' })
    }
  };
  app.sourceControl = createSourceControl(app);
  cleanup.defer(() => app.sourceControl.close());
  await writeFile(join(path, 'qa_probe.py'), 'print(\'{"recovery":{"draft":0}}\')\n');
  return { dir, project, store, app };
}

test(
  'recovery replays a generic failure and keeps one clean isolated writer across retries',
  { skip: process.platform !== 'darwin' },
  async t => {
    const { project, store, app } = await fixture(t);
    const original = store.newTicket(project, { title: 'Preserve unsaved drafts' });
    original.questions.push({ question: 'Which editor?', answer: '' });
    store.put('tickets', original);
    store.put('local_settings', {
      id: 'quality:' + project.id,
      folder: project.path,
      links: [{ caseId: 'recovery', ticketId: original.id }]
    });
    const r = await recoverProject(app, project);
    assert.ok(r.passed, r.failedCheck);
    assert.deepEqual(r.replay.observations.find(row => row.id === 'recovery').states, ['failed', 'failed', 'failed']);
    assert.deepEqual(r.groups[0].members, [original.id]);
    const writer = store.get('tickets', r.groups[0].ticketId);
    assert.ok(writer.workCopy.path.endsWith(writer.id));
    assert.notEqual(writer.workCopy.path, project.path);
    assert.deepEqual(writer.qaDefect.caseIds, ['recovery']);
    const again = await recoverProject(app, project);
    assert.equal(again.groups[0].ticketId, writer.id);
    assert.equal(again.groups[0].reused, true);
    assert.equal(again.replay.seed, r.replay.seed);
    assert.notEqual(again.replay.rotation, r.replay.rotation);
    assert.deepEqual(store.get('tickets', original.id), original);
    assert.equal(store.all('tickets').length, 2);
    assert.equal(store.all('runs').length, 0);
    assert.equal(app.projectRecovery, null);
  }
);

test('manual stop and a changed baseline cannot leave a partial repair', async t => {
  const { app, project, store } = await fixture(t);
  const control = app.sourceControl;
  app.sourceControl = {
    ...control,
    recoveryBase: async (...args) => {
      app.projectRecovery.controller.abort();
      return control.recoveryBase(...args);
    }
  };
  await assert.rejects(recoverProject(app, project), { name: 'AbortError' });
  assert.equal(store.all('tickets').length, 0);
  app.sourceControl = control;
  await writeFile(join(project.path, 'qa_probe.py'), 'print(42)');
  await assert.rejects(recoverProject(app, project), /diverged/);
  assert.equal(app.projectRecovery, null);
  assert.equal(store.all('tickets').length, 0);
});

test('reproduced failures group by connected files and retain earlier passing checks', () => {
  const rows = ['a', 'b', 'c', 'd', 'unconfirmed', 'external'].map(id => ({
    id,
    status: 'failed',
    reproduced: id !== 'unconfirmed',
    level: id === 'external' ? 3 : 1
  }));
  const files = [['one'], ['two'], ['one', 'two'], ['third']];
  const groups = repairGroups(
    rows,
    rows.map(r => ({ caseId: r.id, ticketId: r.id })),
    files.map((files, i) => ({ files, ticketId: rows[i].id }))
  );
  assert.deepEqual(
    groups.map(g => g.ids),
    [['a', 'b', 'c'], ['d']]
  );
  assert.deepEqual(
    regressionGaps(
      null,
      [{ id: 'a', status: 'passed' }],
      [{ qaDefect: { caseIds: ['a'] }, recoveryGroup: { protectedCases: ['before'] } }]
    ),
    ['before']
  );
});

test('a cancelled no-op preserves a checkpoint only on identical source and revision', () => {
  const t = { id: 'a', revision: 4 };
  const change = {
    type: 'execute',
    ticketId: t.id,
    revision: t.revision,
    id: 'old',
    sourceCheckpoint: { sha: 'one', changed: true }
  };
  const later = { ...change, id: 'next', status: 'cancelled', sourceCheckpoint: { sha: 'one', changed: false } };
  assert.equal(lastChange(t, [change, later], 'one'), change);
  assert.equal(lastChange(t, [change, later], 'other'), undefined);
  assert.equal(lastChange(t, [change, { ...later, failureKind: 'unsafe' }], 'one'), undefined);
});

test('counter reservations survive failures, include earlier pairs and prevent symlink writes', async t => {
  const { dir, project, store } = await fixture(t);
  store.put('local_settings', { id: 'pair', projectId: project.id, builds: [{ build: '47' }] });
  assert.equal(reserveBuilds(store, project.id, 2, 2), 48);
  const root = join(dir, 'isolated'),
    signal = new AbortController().signal;
  await mkdir(join(project.path, 'build'));
  await writeFile(join(project.path, 'build/build-number'), '8');
  await mkdir(root);
  assert.equal(await prepareBuild(store, project, root, { native: true }, signal), 50);
  assert.equal(await readFile(join(root, 'build/build-number'), 'utf8'), '49\n');
  assert.equal(await readFile(join(project.path, 'build/build-number'), 'utf8'), '8');
  const unsafe = join(dir, 'unsafe');
  await mkdir(unsafe);
  await symlink(join(project.path, 'build'), join(unsafe, 'build'));
  await assert.rejects(prepareBuild(store, project, unsafe, { native: true }, signal), /Unsafe/);
  assert.equal(reserveBuilds(store, project.id), 51);
});

test('an offline recovery cannot call the authenticated runtime even with a stale policy', async () => {
  const app = { autopilot: { status: () => ({ offlineRecovery: true, status: 'running', buildInbox: 'enabled' }) } };
  await checkBuildInbox(app, '/', { id: 'a' }, [], { passed: true }, new AbortController().signal);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyWorkspace, createWorkspace, scanFolder, workspaceChanges } from '../lib/ticket-workspace.mjs';
import { resolveChanges } from '../lib/conflict-resolution.mjs';

const original = 'first\n2\n3\nmiddle\n5\n6\nlast\n';
async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'resolve-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'project'),
    dataDir = join(root, 'data');
  const project = {
    id: 'p',
    workspace: 'work',
    path,
    isolation: 'ticket',
    integration: true,
    autonomy: 'L4',
    updatedAt: 'now',
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['file'],
      commands: [{ name: 'Check', kind: 'test', argv: ['test'] }]
    }
  };
  await mkdir(path);
  await writeFile(join(path, 'file'), original);
  const tickets = [],
    seen = [];
  const ids = ticketId => ({ folder: path, dataDir, projectId: 'p', ticketId });
  for (const id of ['one', 'two', 'three']) {
    const copy = await createWorkspace(ids(id));
    tickets.push({
      id,
      title: '<' + id + '>',
      projectId: 'p',
      workspace: 'work',
      status: 'review',
      revision: 1,
      phases: [{ status: 'completed' }],
      workCopy: { ...copy, status: 'active', folder: path }
    });
  }
  const file = i => join(tickets[i].workCopy.path, 'file');
  const edit = (i, value) => writeFile(file(i), value);
  const app = {
    dataDir,
    projectPath: async x => x,
    queue: { preferences: () => ({}) },
    store: {
      all: () => tickets,
      get: (key, id) => (key === 'projects' ? project : tickets.find(t => t.id === id)),
      put: (_, row) => row
    },
    verificationOptions: {
      commandImpl: async (_, { root }) => {
        seen.push(await readFile(join(root, 'file'), 'utf8'));
        return { passed: true, exitCode: 0, log: '1 test' };
      }
    }
  };
  const plan = async () =>
    resolveChanges(
      project,
      await Promise.all(
        tickets.map(async ticket => ({
          ticket,
          tree: ticket.workCopy.path,
          changes: await workspaceChanges(ids(ticket.id), true)
        }))
      ),
      await scanFolder(path)
    );
  return { project, app, tickets, file, edit, seen, ids, plan };
}

test('AU-29 coalesces identical text and deletions but refuses competing permissions, binary, markers and delete/edit', async t => {
  const { file, edit, plan } = await setup(t);
  for (const [text, expected] of [
    ['same', 'identical'],
    ['a\0b', 'conflict'],
    ['<<<<<<< copy\n', 'conflict'],
    [Buffer.from([255]), 'conflict']
  ]) {
    await edit(0, text);
    await edit(1, text);
    assert.equal((await plan()).report.files[0].outcome, expected);
  }
  await edit(0, 'text');
  await edit(1, 'text');
  await chmod(file(1), 0o700);
  assert.match((await plan()).report.files[0].reason, /permissions/);
  await rm(file(1));
  assert.equal((await plan()).report.blocked, 1);
  await rm(file(0));
  assert.equal((await plan()).report.resolved, 1);
});

test('AU-29 verifies independent edits from three copies together and rechecks after tests', async t => {
  const { checkGroup } = await import('../lib/integration-group.mjs');
  const { app, project, tickets, edit, seen, file } = await setup(t);
  for (const [i, name] of ['first', 'middle', 'last'].entries())
    await edit(i, original.replace(name, name.toUpperCase()));
  for (const members of [tickets, tickets.slice().reverse()]) {
    const result = await checkGroup(app, project, members);
    assert.ok(result.passed, result.message);
    assert.equal(result.resolution.files[0].outcome, 'merged');
    assert.equal(seen.at(-1), original.toUpperCase());
    assert.ok(!JSON.stringify(result).includes('MIDDLE'));
  }
  const run = app.verificationOptions.commandImpl;
  app.verificationOptions.commandImpl = async (...args) => {
    await edit(2, 'late change');
    return run(...args);
  };
  const stale = await checkGroup(app, project, tickets);
  assert.equal(stale.passed, false);
  assert.equal(stale.preview, '');
  assert.equal(await readFile(join(project.path, 'file'), 'utf8'), original);
  assert.equal(await readFile(file(1), 'utf8'), original.replace('middle', 'MIDDLE'));
});

test('AU-29 competing sections block execution and identify only the conflicting pair, including on held L4 copies', async t => {
  const { checkGroup, inspectOverlap } = await import('../lib/integration-group.mjs');
  const { evidencePanel } = await import('../public/evidence-panel.js');
  const { app, project, tickets, edit, seen } = await setup(t);
  await edit(0, original.replace('last', 'A'));
  await edit(1, original.replace('first', 'B'));
  await edit(2, original.replace('last', 'C'));
  const group = await checkGroup(app, project, tickets);
  assert.equal(group.passed, false);
  assert.equal(group.fingerprint, '');
  assert.deepEqual(group.resolution.files[0].competing, ['one', 'three']);
  tickets[2].questions = [{ answer: '' }];
  project.integration = false;
  const selection = tickets.map(t => ({ ticketId: t.id }));
  const overlap = await inspectOverlap(app, project, selection);
  assert.equal(overlap.files[0].conflicts, 1);
  assert.equal(overlap.blocked, 1);
  assert.deepEqual(seen, []);
  const html = String(evidencePanel({ tickets, autopilot: [{ projectId: 'p', overlap }] }, project, x => x));
  assert.match(html, /&lt;one&gt;/);
  assert.deepEqual(overlap.alternatives, [
    ['two', 'three'],
    ['one', 'two']
  ]);
  assert.match(html, /&lt;one&gt; \+ &lt;two&gt;/);
  tickets[2].dependencies = ['one'];
  assert.deepEqual((await inspectOverlap(app, project, selection)).alternatives, [['one', 'two']]);
  assert.equal(await inspectOverlap(app, { ...project, autonomy: 'L3' }, selection), null);
});

test('AU-29 only an exact accepted ancestor can reconcile project drift in a disposable group', async t => {
  const { checkGroup } = await import('../lib/integration-group.mjs');
  const { app, project, tickets, edit, seen, ids } = await setup(t);
  await edit(0, original.replace('last', 'accepted'));
  await edit(1, original.replace('first', 'new'));
  const args = ids('one');
  await applyWorkspace({ ...args, target: project.path });
  const check = () => checkGroup(app, project, tickets.slice(1));
  assert.equal((await check()).passed, false);
  tickets[0].status = 'done';
  const result = await check();
  assert.ok(result.passed, result.message);
  assert.equal(result.resolution.drift, 1);
  assert.deepEqual(seen, [original.replace('last', 'accepted').replace('first', 'new')]);
  await writeFile(join(args.dataDir, 'workspaces', 'p', 'one', 'saved', 'file'), 'wrong');
  assert.equal((await check()).passed, false);
  assert.equal(seen.length, 1);
  assert.equal(await readFile(join(project.path, 'file'), 'utf8'), original.replace('last', 'accepted'));
});

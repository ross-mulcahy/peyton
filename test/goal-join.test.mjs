import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readFile,
  realpath,
  readdir,
  chmod,
  lstat,
  symlink,
  link
} from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { goalBaseTree } from '../lib/goal-join.mjs';
import { prepareWorkspace, ticketView } from '../lib/ticket-folder.mjs';
import { workspaceChanges, workspacePaths, scanFolder, treeFingerprint } from '../lib/ticket-workspace.mjs';

const fingerprint = async folder => treeFingerprint(await scanFolder(folder, { goal: true }));
const write = async (root, path, text) => {
  const filename = join(root, path);
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, text);
};
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-join-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'Source'),
    dataDir = join(root, 'data');
  await write(folder, 'a.js', 'original');
  await write(folder, 'a/b.txt', 'unchanged');
  await write(folder, 'remove.js', 'obsolete');
  const project = {
    id: 'p',
    path: folder,
    workspace: 'personal',
    isolation: 'ticket',
    goalProject: true,
    initialTree: await fingerprint(folder)
  };
  const tickets = [],
    runs = [];
  const store = {
    get: (table, id) => (table === 'tickets' ? tickets : runs).find(x => x.id === id),
    where: (table, key, value) => runs.filter(r => r[key] === value)
  };
  function ticket(id, dependencies = []) {
    const row = {
      id,
      projectId: project.id,
      workspace: 'personal',
      goalRunId: 'scope',
      status: 'ready',
      revision: 1,
      phases: [{ status: 'completed' }],
      questions: [],
      dependencies
    };
    tickets.push(row);
    return row;
  }
  async function prepare(row, limits = undefined) {
    const copy = await prepareWorkspace({ dataDir, project, ticket: row, tickets, app: { store }, limits });
    if (copy) row.workCopy = copy;
    return row.workCopy.path;
  }
  async function verified(id, dependencies, edit) {
    const row = ticket(id, dependencies);
    const path = await prepare(row);
    const before = await fingerprint(path);
    await edit(path);
    const tree = await fingerprint(path);
    row.status = 'review';
    const buildRunId = id + '-edit',
      checksRunId = id + '-tests',
      reviewRunId = id + '-review';
    const run = { ticketId: id, projectId: project.id, status: 'succeeded', revision: 1 };
    runs.push(
      {
        ...run,
        id: buildRunId,
        type: 'execute',
        allowEdits: true,
        goalChange: { before, after: tree, paths: ['work'] },
        claimCheck: { passed: true }
      },
      {
        ...run,
        id: checksRunId,
        type: 'verification',
        postBuild: { buildRunId },
        report: {
          tree,
          passed: true,
          checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 1 } }]
        }
      },
      {
        ...run,
        id: reviewRunId,
        type: 'review',
        reviewOf: { buildRunIds: [buildRunId], checksRunId },
        review: { verdict: 'approve', criteria: [{ id: 'AC1', status: 'met', evidence: 'passed' }] }
      }
    );
    row.verified = { tree, revision: 1, buildRunId, checksRunId, reviewRunId };
    return row;
  }
  const options = id => ({ dataDir, projectId: project.id, ticketId: id, folder });
  const tree = row => goalBaseTree(store, project, row);
  return { root, project, store, tickets, runs, ticket, prepare, verified, tree, options };
}

test('first fork merges disjoint changes and deletions in stable scan order and starts a clean private workspace', async t => {
  const f = await fixture(t);
  const a = await f.verified('left', [], async path => {
    await write(path, 'a/addition.js', 'one');
    await write(path, 'a.js', 'left');
    await write(path, 'dist/cache', 'ignored');
  });
  const b = await f.verified('right', [], async path => {
    await rm(join(path, 'remove.js'));
    await chmod(join(path, 'a/b.txt'), 0o751);
    await write(path, 'b.js', 'two');
    await write(path, '__proto__', 'safe');
  });
  const row = f.ticket('join', [a.id, b.id]);
  const expected = await f.tree(row);
  assert.equal(await f.tree({ ...row, dependencies: [b.id, a.id] }), expected);
  assert.equal(await f.tree({ ...a, dependencies: undefined }), f.project.initialTree);
  const copy = await f.prepare(row);
  assert.equal(await fingerprint(copy), expected);
  assert.equal(await f.tree(row), expected);
  assert.equal(await goalBaseTree(f.store, ticketView(f.project, row), row), expected);
  assert.deepEqual(row.workCopy.joined, ['left', 'right']);
  assert.equal(row.workCopy.basedOn, 'left');
  assert.equal(row.workCopy.combinedFingerprint, expected);
  assert.deepEqual(await workspaceChanges(f.options(row.id)), []);
  assert.equal(await readFile(join(copy, 'a.js'), 'utf8'), 'left');
  assert.equal(await readFile(join(copy, 'a/addition.js'), 'utf8'), 'one');
  assert.equal(await readFile(join(copy, 'b.js'), 'utf8'), 'two');
  assert.equal(await readFile(join(copy, '__proto__'), 'utf8'), 'safe');
  assert.equal((await lstat(join(copy, 'a/b.txt'))).mode & 0o777, 0o751);
  for (const name of ['remove.js', 'dist']) await assert.rejects(lstat(join(copy, name)), { code: 'ENOENT' });
  await write(copy, 'b.js', 'integrator');
  assert.equal(await f.tree(row), expected, 'join base is independent of later edits');
  for (const parent of [a, b]) assert.equal(await fingerprint(parent.workCopy.path), parent.verified.tree);
  assert.equal(await fingerprint(f.project.path), f.project.initialTree);
  assert.deepEqual(
    (await readdir(f.root)).filter(n => n.startsWith('.goal-join-')),
    []
  );
});

test('both siblings inherit exactly the same non-root parent, deduplicate identical edits and allow subsequent serial work', async t => {
  const f = await fixture(t);
  const base = await f.verified('base', [], p => write(p, 'foundation.js', 'initial'));
  const inherited = async p => {
    await write(p, 'foundation.js', 'shared');
    await rm(join(p, 'a.js'));
  };
  const a = await f.verified('left', [base.id], async p => {
    await inherited(p);
    await write(p, 'left.js', 'a');
  });
  const b = await f.verified('right', [base.id], async p => {
    await inherited(p);
    await write(p, 'right.js', 'b');
  });
  assert.equal(await f.tree(a), base.verified.tree);
  const row = await f.verified('join', [a.id, b.id], p => write(p, 'integrated.js', 'product'));
  const last = f.ticket('final', [row.id]);
  const copy = await f.prepare(last);
  assert.equal(await fingerprint(copy), row.verified.tree);
  assert.equal(await readFile(join(copy, 'foundation.js'), 'utf8'), 'shared');
  assert.equal(await readFile(join(copy, 'left.js'), 'utf8'), 'a');
  assert.equal(await readFile(join(copy, 'right.js'), 'utf8'), 'b');
  await assert.rejects(lstat(join(copy, 'a.js')), { code: 'ENOENT' });
  await write(base.workCopy.path, 'foundation.js', 'changed');
  await assert.rejects(f.tree(row), { code: 'stale_evidence' });
});

for (const [kind, left, right] of [
  ['edit/edit', p => write(p, 'a.js', 'a'), p => write(p, 'a.js', 'b')],
  ['edit/delete', p => write(p, 'a.js', 'a'), p => rm(join(p, 'a.js'))],
  ['mode/content', p => chmod(join(p, 'a.js'), 0o751), p => write(p, 'a.js', 'changed')],
  ['file/directory', p => write(p, 'new', 'file'), p => write(p, 'new/child', 'child')],
  ['directory aliases', p => write(p, 'Lib/foo.js', 'a'), p => write(p, 'lib/bar.js', 'b')],
  ['different additions', p => write(p, 'new.js', 'a'), p => write(p, 'new.js', 'b')]
])
  test('rejects ' + kind + ' conflict without writing to either sibling or creating a join', async t => {
    const f = await fixture(t);
    const a = await f.verified('a', [], left),
      b = await f.verified('b', [], right);
    const row = f.ticket('join', [a.id, b.id]);
    await assert.rejects(f.tree(row), /conflict/);
    await assert.rejects(f.prepare(row), /conflict/);
    const paths = workspacePaths(f.options(row.id).dataDir, f.project.id, row.id, f.project.path);
    for (const path of [paths.root, paths.tree]) await assert.rejects(lstat(path), { code: 'ENOENT' });
    for (const parent of [a, b]) assert.equal(await fingerprint(parent.workCopy.path), parent.verified.tree);
  });

test('rejects stale test reports, changed ancestry, missing parents, invalid IDs and mismatched copy receipts', async t => {
  const f = await fixture(t);
  const a = await f.verified('first', [], p => write(p, 'left.js', 'a'));
  const b = await f.verified('second', [], p => write(p, 'right.js', 'b'));
  const row = f.ticket('join', [a.id, b.id]);
  for (const deps of [[a.id, a.id], [a.id, 'missing'], ['../bad'], [row.id], [a.id, b.id, 'other']])
    await assert.rejects(f.tree({ ...row, dependencies: deps }), { code: 'stale_evidence' });
  const check = f.store.get('runs', b.verified.checksRunId),
    edit = f.store.get('runs', a.verified.buildRunId);
  for (const [object, key, value] of [
    [check.report, 'passed', false],
    [check.report, 'tree', a.verified.tree],
    [edit.goalChange, 'before', a.verified.tree],
    [a, 'revision', 2],
    [b, 'goalRunId', 'other'],
    [b, 'projectId', 'other'],
    [a.workCopy, 'path', b.workCopy.path],
    [a.workCopy, 'basedOn', 'other']
  ]) {
    const original = object[key];
    object[key] = value;
    await assert.rejects(f.tree(row), { code: 'stale_evidence' });
    object[key] = original;
  }
  const other = await f.verified('unrelated', [a.id], p => write(p, 'unrelated', 'new'));
  await assert.rejects(f.tree({ ...row, dependencies: [b.id, other.id] }), { code: 'stale_evidence' });
  await f.prepare(row);
  row.workCopy.joined.reverse();
  await assert.rejects(f.tree(row), { code: 'stale_evidence' });
  row.workCopy.joined.reverse();
  row.workCopy.combinedFingerprint = a.verified.tree;
  await assert.rejects(f.prepare(row), { code: 'stale_evidence' });
});

test('stale bytes, special links and oversized merges cannot become a starting point', async t => {
  const f = await fixture(t);
  const a = await f.verified('left', [], p => write(p, 'one', 'a'));
  const b = await f.verified('right', [], p => write(p, 'two', 'b'));
  const row = f.ticket('join', [a.id, b.id]);
  const right = b.workCopy.path;
  await write(right, 'two', 'c');
  await assert.rejects(f.prepare(row), { code: 'stale_evidence' });
  await write(right, 'two', 'b');
  const extra = join(right, 'extra');
  await symlink(a.workCopy.path, extra);
  await assert.rejects(f.prepare(row), /links/);
  await rm(extra);
  await link(join(a.workCopy.path, 'one'), extra);
  await assert.rejects(f.prepare(row), /links/);
  await rm(extra);
  await assert.rejects(f.prepare(row, { files: 4, bytes: 1024 }), { code: 'too_large' });
  assert.deepEqual(
    (await readdir(f.root)).filter(n => n.startsWith('.goal-join-')),
    []
  );
  await f.prepare(row);
});

test('a concurrent ticket cannot claim an inherited file, a directory or an alias of either before launch', async t => {
  const f = await fixture(t);
  const base = await f.verified('base', [], async p => {
    await write(p, 'app/main.mjs', 'main');
    await write(p, 'lib', 'file');
    await write(p, 'folder.js/inside.js', 'inner');
  });
  const row = f.ticket('concurrent', [base.id]);
  for (const path of [
    'a.js',
    'app/main.mjs',
    'APP/main.mjs',
    'app/MAIN.mjs',
    'App/new.mjs',
    'lib/new.mjs',
    'folder.js'
  ]) {
    row.concurrent = { paths: [path, 'test/new.test.js'] };
    await assert.rejects(f.prepare(row), /conflict/);
    const copy = workspacePaths(f.options(row.id).dataDir, f.project.id, row.id, f.project.path);
    await assert.rejects(lstat(copy.tree), { code: 'ENOENT' });
  }
  row.concurrent = { paths: ['app/new.mjs', 'test/new.test.js'] };
  const copy = await f.prepare(row);
  assert.equal(await fingerprint(copy), base.verified.tree);
});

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
import { hasGoalConflictMarkers } from '../lib/goal-merge.mjs';
import { goalTicketLimit } from '../lib/goal-plan.mjs';
import { prepareWorkspace, ticketView } from '../lib/ticket-folder.mjs';
import { workspaceChanges, workspacePaths, scanFolder, treeFingerprint } from '../lib/ticket-workspace.mjs';

const fingerprint = async folder => treeFingerprint(await scanFolder(folder, { goal: true }));
const write = async (root, path, text) => {
  const filename = join(root, path);
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, text);
};
async function fixture(t, graph = false) {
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
  function ticket(id, dependencies = [], paths = undefined) {
    const row = {
      id,
      projectId: project.id,
      workspace: 'personal',
      goalRunId: 'scope',
      status: 'ready',
      revision: 1,
      phases: [{ status: 'completed' }],
      questions: [],
      ...(graph ? { goalGraph: true } : {}),
      ...(paths ? { concurrent: { paths } } : {}),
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
  async function verified(id, dependencies, edit, paths = undefined) {
    const row = ticket(id, dependencies, paths);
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

test('graph joins combine unequal depths, three roots and redundant edges without replaying shared edits', async t => {
  const f = await fixture(t, true);
  const a = await f.verified('a', [], p => write(p, 'a.js', 'one'));
  const b = await f.verified('b', [], async p => {
    await rm(join(p, 'remove.js'));
    await write(p, 'lib/price.js', 'price');
  });
  const c = await f.verified('c', [], p => write(p, 'other.js', 'other'));
  const d = await f.verified('d', ['a', 'b'], async p => {
    await write(p, 'a.js', 'two');
    await write(p, 'left', 'added');
  });
  const e = await f.verified('e', ['b', 'c'], async p => {
    await write(p, 'other.js', 'changed');
    await write(p, 'right', 'new');
  });
  const g = await f.verified('g', ['a', 'd'], async p => {
    await write(p, 'a.js', 'three');
    await chmod(join(p, 'lib/price.js'), 0o751);
  });
  const ids = ['a', 'b', 'c', 'd', 'e', 'g'];
  const row = f.ticket('join', ids);
  const expected = await f.tree(row);
  assert.equal(await f.tree({ ...row, dependencies: ['e', 'g'] }), expected);
  assert.equal(await f.tree({ ...row, dependencies: [...ids].reverse() }), expected);
  const copy = await f.prepare(row);
  assert.deepEqual(row.workCopy.joined, ids);
  assert.equal(row.workCopy.combinedFingerprint, expected);
  assert.equal(await fingerprint(copy), expected);
  assert.deepEqual(await workspaceChanges(f.options(row.id)), []);
  const read = name => readFile(join(copy, name), 'utf8');
  assert.equal(await read('a.js'), 'three');
  assert.equal(await read('other.js'), 'changed');
  assert.equal(await read('left'), 'added');
  assert.equal(await read('right'), 'new');
  assert.equal(await read('lib/price.js'), 'price');
  assert.equal((await lstat(join(copy, 'lib/price.js'))).mode & 0o777, 0o751);
  await assert.rejects(read('remove.js'), { code: 'ENOENT' });
  await write(copy, 'left', 'private');
  for (const node of [a, b, c, d, e, g]) assert.equal(await fingerprint(node.workCopy.path), node.verified.tree);
});

test('all independent writers of identical bytes remain represented until an edit depends on each', async t => {
  const f = await fixture(t, true);
  for (const id of ['one', 'two']) await f.verified(id, [], p => write(p, 'a.js', 'same'));
  await f.verified('only-one', ['one'], p => write(p, 'a.js', 'different'));
  const hashes = new Set();
  for (const ids of [
    ['only-one', 'two'],
    ['two', 'only-one'],
    ['one', 'two', 'only-one']
  ]) {
    const row = f.ticket('ambiguous-' + f.tickets.length, ids);
    const copy = await f.prepare(row);
    assert.deepEqual(row.workCopy.conflictPaths, ['a.js']);
    hashes.add(await fingerprint(copy));
  }
  assert.equal(hashes.size, 1);
  const dependent = await f.verified('after-both', ['one', 'two'], p => write(p, 'a.js', 'resolved'));
  const joined = await f.prepare(f.ticket('ok', ['one', 'two', dependent.id]));
  assert.equal(await readFile(join(joined, 'a.js'), 'utf8'), 'resolved');
});

test('a later deletion or explicit revert remains a write even when it restores the initial tree', async t => {
  const f = await fixture(t, true);
  await f.verified('add', [], p => write(p, 'new.js', 'first'));
  await f.verified('delete', ['add'], p => rm(join(p, 'new.js')));
  await f.verified('independent', [], p => write(p, 'new.js', 'replacement'));
  await assert.rejects(f.prepare(f.ticket('conflict', ['delete', 'independent'])), /conflict/);
  await f.verified('edit', [], p => write(p, 'a.js', 'changed'));
  await f.verified('undo', ['edit'], p => write(p, 'a.js', 'original'));
  await f.verified('other', [], p => write(p, 'a.js', 'new content'));
  const revert = f.ticket('revert-conflict', ['undo', 'other']);
  await f.prepare(revert);
  assert.deepEqual(revert.workCopy.conflictPaths, ['a.js']);
  const restored = await f.prepare(f.ticket('restored', ['add', 'delete', 'edit', 'undo']));
  assert.equal(await fingerprint(restored), f.project.initialTree);
});

test('independent graph nodes may inherit a join and must add exactly their new files', async t => {
  const f = await fixture(t, true);
  const module = async (id, deps, extra = async () => {}) =>
    f.verified(
      id,
      deps,
      async p => {
        await write(p, id + '.mjs', 'source');
        await write(p, id + '.test.mjs', 'test');
        await extra(p);
      },
      [id + '.mjs', id + '.test.mjs']
    );
  await module('left', []);
  await module('right', []);
  await module('upper', ['left', 'right']);
  await f.verified('wire', ['left', 'right'], p => write(p, 'left.mjs', 'integrated'));
  const combined = await f.prepare(f.ticket('join', ['upper', 'wire']));
  assert.equal(await readFile(join(combined, 'upper.mjs'), 'utf8'), 'source');
  assert.equal(await readFile(join(combined, 'left.mjs'), 'utf8'), 'integrated');
  await assert.rejects(f.prepare(f.ticket('overlap', ['left', 'right'], ['left.mjs', 'new.test.js'])), /conflict/);
  await module('bad', ['left', 'right'], p => write(p, 'a.js', 'outside scope'));
  await assert.rejects(f.prepare(f.ticket('after-bad', ['bad'])), { code: 'stale_evidence' });
  await f.verified('duplicate', [], p => write(p, 'right.mjs', 'source'));
  await assert.rejects(f.tree(f.ticket('duplicate-owner', ['right', 'duplicate'])), /conflict/);
});

test('graph ancestry rejects cycles, altered nested receipts, foreign modes and stale historical snapshots', async t => {
  const f = await fixture(t, true);
  const a = await f.verified('a', [], p => write(p, 'one', 'first'));
  await f.verified('b', [], p => write(p, 'two', 'second'));
  const ab = await f.verified('ab', ['a', 'b'], p => write(p, 'three', 'third'));
  await f.verified('d', ['ab'], p => write(p, 'four', 'fourth'));
  const row = f.ticket('final', ['d']);
  const before = await f.tree(row);
  for (const [object, key, value] of [
    [ab.workCopy, 'joined', ['b', 'a']],
    [ab.workCopy, 'combinedFingerprint', a.verified.tree],
    [a, 'goalGraph', false],
    [f.store.get('runs', ab.verified.buildRunId).goalChange, 'before', a.verified.tree]
  ]) {
    const original = object[key];
    object[key] = value;
    await assert.rejects(f.tree(row), { code: 'stale_evidence' });
    object[key] = original;
  }
  a.dependencies = ['d'];
  a.workCopy.basedOn = 'd';
  await assert.rejects(f.tree(row), { code: 'stale_evidence' });
  a.dependencies = [];
  a.workCopy.basedOn = null;
  assert.equal(await f.tree(row), before);
  await write(a.workCopy.path, 'one', 'stale');
  await assert.rejects(f.tree(row), { code: 'stale_evidence' });
});

test('a dense graph visits each ancestor once and rejects a plan over the graph limit', async t => {
  const f = await fixture(t, true);
  const ids = [];
  for (let n = 0; n < 10; n++) {
    const id = 'node' + n;
    await f.verified(id, [...ids], p => write(p, 'file' + n, String(n)));
    ids.push(id);
  }
  const get = f.store.get,
    reads = new Map();
  f.store.get = (table, id) => {
    if (table === 'tickets') reads.set(id, (reads.get(id) ?? 0) + 1);
    return get(table, id);
  };
  const expected = await f.tree(f.ticket('final', [...ids]));
  assert.equal(expected, get('tickets', ids.at(-1)).verified.tree);
  assert.equal(reads.size, ids.length);
  assert.ok([...reads.values()].every(count => count === 1));
  await assert.rejects(
    f.tree(
      f.ticket(
        'huge',
        Array.from({ length: goalTicketLimit }, (_, n) => 'node' + n)
      )
    ),
    { code: 'stale_evidence' }
  );
});

test('three independent text edits use the verified common ancestor and reproduce the same bytes across joins', async t => {
  const f = await fixture(t, true);
  const name = 'src/pricing.mjs';
  const base = 'one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix';
  await f.verified('foundation', [], p => write(p, name, base));
  const edits = [
    ['A', 'one', 'first'],
    ['B', 'three\r\n', ''],
    ['C', 'five', 'five\r\nnew']
  ];
  for (const [id, before, after] of edits)
    await f.verified(id, ['foundation'], p => write(p, name, base.replace(before, after)));
  const ids = ['A', 'B', 'C'];
  const expected = await f.tree(f.ticket('planned', ids));
  assert.equal(await f.tree(f.ticket('reversed', ['C', 'B', 'A'])), expected);
  const row = await f.verified('combined', ids, async p => {
    assert.equal(await readFile(join(p, name), 'utf8'), 'first\r\ntwo\r\nfour\r\nfive\r\nnew\r\nsix');
    assert.equal(await fingerprint(p), expected);
    await write(p, 'assembled.mjs', 'assembled');
  });
  assert.equal(row.workCopy.conflictPaths, undefined);
  assert.equal(row.workCopy.combinedFingerprint, expected);
  assert.equal(await f.tree(structuredClone(row)), expected);
  const followup = await f.prepare(f.ticket('next', ['combined', 'B']));
  assert.equal(await fingerprint(followup), row.verified.tree);
  for (const id of ['foundation', ...ids]) {
    const prior = f.store.get('tickets', id);
    assert.equal(await fingerprint(prior.workCopy.path), prior.verified.tree);
  }
  await write(f.store.get('tickets', 'B').workCopy.path, name, base);
  await assert.rejects(f.tree(row), { code: 'stale_evidence' });
});

test('three independent data object deltas preserve UTF-8 data, additions and deletions deterministically', async t => {
  const f = await fixture(t, true);
  const base = { one: 'a', untouched: { label: 'é' }, obsolete: [1, 2] };
  const save = (root, data) => write(root, 'data.json', JSON.stringify(data) + '\n');
  await f.verified('base', [], p => save(p, base));
  await f.verified('one', ['base'], p => save(p, { ...base, one: 'updated', z: true }));
  await f.verified('two', ['base'], p => save(p, { ...base, obsolete: undefined }));
  await f.verified('three', ['base'], p => save(p, { ...base, newKey: ['x', 'y'] }));
  const row = f.ticket('join', ['one', 'two', 'three']);
  const copy = await f.prepare(row);
  assert.equal(
    await readFile(join(copy, 'data.json'), 'utf8'),
    '{"one":"updated","untouched":{"label":"é"},"newKey":["x","y"],"z":true}\n'
  );
  assert.equal(row.workCopy.conflictPaths, undefined);
  assert.equal(await f.tree(f.ticket('alternate', ['three', 'two', 'one'])), await fingerprint(copy));
});

test('ambiguous edits are retained as complete marked variants only for the integrator, with replayable proof of resolution', async t => {
  const f = await fixture(t, true);
  await f.verified('base', [], p => write(p, 'common.txt', 'a\na\nb\n'));
  for (const [id, text] of [
    ['one', 'a\nb\n'],
    ['two', 'a\na\nc\n']
  ]) {
    await f.verified(id, ['base'], async p => {
      await write(p, 'common.txt', text);
      await write(p, 'new.js', id);
    });
  }
  const ids = ['one', 'two'];
  const partial = f.ticket('independent', ids, ['extra.mjs', 'extra.test.mjs']);
  await assert.rejects(f.prepare(partial), /conflict/);
  const expected = await f.tree(f.ticket('check', ids));
  const joined = await f.verified('repair', ids, async p => {
    assert.equal(await fingerprint(p), expected);
    const marked = await readFile(join(p, 'common.txt'), 'utf8');
    assert.ok(hasGoalConflictMarkers(marked));
    assert.equal(
      marked,
      '<<<<<<< PEYTON_CONFLICT BASE\na\na\nb\n======= PEYTON_CONFLICT one\na\nb\n======= PEYTON_CONFLICT two\na\na\nc\n>>>>>>> PEYTON_CONFLICT END\n'
    );
    assert.ok(hasGoalConflictMarkers(await readFile(join(p, 'new.js'), 'utf8')));
    await write(p, 'common.txt', 'a\nc\n');
    await write(p, 'new.js', 'export const value = 2;\n');
  });
  assert.deepEqual(joined.workCopy.conflictPaths, ['common.txt', 'new.js']);
  const resolved = [];
  assert.equal(await goalBaseTree(f.store, f.project, joined, resolved), expected);
  assert.deepEqual(resolved, []);
  const next = f.ticket('downstream', ['repair']);
  assert.equal(await f.tree(next), joined.verified.tree);
  joined.workCopy.conflictPaths.pop();
  await assert.rejects(f.tree(next), { code: 'stale_evidence' });
  await assert.rejects(f.tree(joined), { code: 'stale_evidence' });
});

test('a claimed resolution retaining markers, changing mode or deleting a disputed file cannot feed downstream work', async t => {
  const f = await fixture(t, true);
  for (const id of ['one', 'two']) await f.verified(id, [], p => write(p, 'a.js', id));
  for (const [id, edit] of [
    ['marked', p => write(p, 'other.js', 'unrelated')],
    ['deleted', p => rm(join(p, 'a.js'))],
    [
      'mode',
      async p => {
        await write(p, 'a.js', 'resolution');
        await chmod(join(p, 'a.js'), 0o751);
      }
    ],
    ['leftover', p => write(p, 'a.js', 'not fixed\n>>>>>>> unresolved\n')]
  ]) {
    const bad = await f.verified(id, ['one', 'two'], edit);
    const unresolved = [];
    await goalBaseTree(f.store, ticketView(f.project, bad), bad, unresolved);
    assert.deepEqual(unresolved, ['a.js']);
    await assert.rejects(f.prepare(f.ticket('after-' + id, [id])), { code: 'stale_evidence' });
  }
});

test('nontext, ambiguous JSON, link and mode hazards never get automatic or marked outputs', async t => {
  const f = await fixture(t, true);
  for (const [id, name, left, right] of [
    ['binary', 'code.js', Buffer.from([0, 3]), 'other'],
    ['utf8', 'code.js', Buffer.from([0xff, 0xff]), 'other'],
    ['executable', 'tool.js', 'run', 'test'],
    ['json', 'data.json', '{"a":1,"a":2}', '{"b":2}'],
    ['poison', 'data.json', '{"__proto__":{}}', '{"b":2}'],
    ['package', 'package.json', '{"a":1}', '{"b":2}'],
    ['size', 'size.js', 'x'.repeat(128 * 1024 + 1), 'y'],
    ['marker', 'code.js', '<<<<<<< PEYTON_CONFLICT BASE', 'clean']
  ]) {
    for (const [label, text] of [
      ['A', left],
      ['B', right]
    ])
      await f.verified(id + label, [], async p => {
        await write(p, name, text);
        if (id === 'executable') await chmod(join(p, name), 0o751);
      });
    await assert.rejects(f.prepare(f.ticket(id + '-join', [id + 'A', id + 'B'])), /conflict/, id);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, access, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWorkspace,
  workspaceChanges,
  applyWorkspace,
  revertWorkspace,
  discardWorkspace,
  workspacePaths
} from '../lib/ticket-workspace.mjs';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-workspace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'project'),
    dataDir = join(dir, 'data');
  await mkdir(join(project, 'src'), { recursive: true });
  await mkdir(join(project, 'node_modules', 'dep'), { recursive: true });
  await writeFile(join(project, 'src', 'a.js'), 'a1\n');
  await writeFile(join(project, 'src', 'b.js'), 'b1\n');
  await writeFile(join(project, 'README.md'), 'readme\n');
  await writeFile(join(project, 'node_modules', 'dep', 'index.js'), 'dep\n');
  const read = path => readFile(join(project, path), 'utf8');
  const exists = path =>
    access(join(project, path)).then(
      () => true,
      () => false
    );
  return { dir, project, dataDir, read, exists };
}

test('a ticket works in its own copy and only its changes reach the project folder', async t => {
  const { dir, project, dataDir, read, exists } = await setup(t);
  const ids = { dataDir, projectId: 'p1', ticketId: 't1', folder: project };
  const created = await createWorkspace(ids);
  assert.equal(created.path, join(dir, '.peyton-tickets', 'project', 't1'), 'beside the project folder');
  assert.equal(created.files, 3, 'node_modules is copied but not tracked');
  const tree = created.path;
  assert.equal(await readFile(join(tree, 'node_modules', 'dep', 'index.js'), 'utf8'), 'dep\n');

  await writeFile(join(tree, 'src', 'a.js'), 'a2\n');
  await rm(join(tree, 'src', 'b.js'));
  await mkdir(join(tree, 'src', 'new'), { recursive: true });
  await writeFile(join(tree, 'src', 'new', 'c.js'), 'c1\n');
  await writeFile(join(tree, 'node_modules', 'dep', 'index.js'), 'changed\n');
  await symlink('/etc/passwd', join(tree, 'link'));
  assert.equal(await read('src/a.js'), 'a1\n', 'the project folder is untouched while the ticket works');

  const changes = await workspaceChanges(ids);
  assert.deepEqual(
    changes.map(c => [c.path, c.change]),
    [
      ['src/a.js', 'modified'],
      ['src/b.js', 'deleted'],
      ['src/new/c.js', 'added']
    ]
  );

  const applied = await applyWorkspace({ ...ids, target: project });
  assert.equal(applied.status, 'applied');
  assert.equal(await read('src/a.js'), 'a2\n');
  assert.equal(await exists('src/b.js'), false);
  assert.equal(await read('src/new/c.js'), 'c1\n');
  assert.equal(await read('node_modules/dep/index.js'), 'dep\n');
  assert.equal(await exists('link'), false);
  assert.deepEqual(await workspaceChanges(ids), [], 'the copy now starts from what was applied');

  // Revert the apply: the project folder goes back and the change waits for acceptance again.
  assert.equal((await revertWorkspace({ ...ids, target: project })).status, 'reverted');
  assert.equal(await read('src/a.js'), 'a1\n');
  assert.equal(await read('src/b.js'), 'b1\n');
  assert.equal(await exists('src/new/c.js'), false);
  assert.equal((await workspaceChanges(ids)).length, 3);
  await applyWorkspace({ ...ids, target: project });

  // A reopened ticket's next acceptance applies only its new change, and only that is reverted.
  await writeFile(join(tree, 'README.md'), 'readme 2\n');
  const again = await applyWorkspace({ ...ids, target: project });
  assert.deepEqual(
    again.changes.map(c => c.path),
    ['README.md']
  );
  assert.equal((await revertWorkspace({ ...ids, target: project })).status, 'reverted');
  assert.equal(await read('README.md'), 'readme\n');
  assert.equal(await read('src/a.js'), 'a2\n');
  await assert.rejects(revertWorkspace({ ...ids, target: project }), /ENOENT/);

  // The copy can go; the project folder keeps its accepted work.
  await discardWorkspace(ids);
  assert.equal(await read('src/new/c.js'), 'c1\n');
});

test('a file changed in the project folder since the copy blocks applying, and nothing is written', async t => {
  const { project, dataDir, read } = await setup(t);
  const first = { dataDir, projectId: 'p1', ticketId: 'first', folder: project },
    second = { dataDir, projectId: 'p1', ticketId: 'second', folder: project };
  const a = await createWorkspace(first);
  const b = await createWorkspace(second);
  await writeFile(join(a.path, 'src', 'a.js'), 'from first\n');
  await writeFile(join(b.path, 'src', 'a.js'), 'from second\n');
  await writeFile(join(b.path, 'README.md'), 'second readme\n');
  assert.equal((await applyWorkspace({ ...first, target: project })).status, 'applied');
  const blocked = await applyWorkspace({ ...second, target: project });
  assert.equal(blocked.status, 'conflict');
  assert.deepEqual(blocked.conflicts, ['src/a.js']);
  assert.equal(await read('README.md'), 'readme\n', 'all or nothing');
  assert.equal(await read('src/a.js'), 'from first\n');
});

test('a dependent built on a prerequisite copy applies cleanly after it', async t => {
  const { project, dataDir, read } = await setup(t);
  const first = { dataDir, projectId: 'p1', ticketId: 'first', folder: project },
    second = { dataDir, projectId: 'p1', ticketId: 'second', folder: project };
  const a = await createWorkspace(first);
  await writeFile(join(a.path, 'src', 'a.js'), 'from first\n');
  const b = await createWorkspace({ ...second, source: a.path, basedOn: 'first' });
  assert.equal(b.basedOn, 'first');
  await writeFile(join(b.path, 'src', 'b.js'), 'from second\n');
  assert.deepEqual(
    (await workspaceChanges(second)).map(c => c.path),
    ['src/b.js'],
    'only the dependent’s own work'
  );
  assert.equal((await applyWorkspace({ ...first, target: project })).status, 'applied');
  assert.equal((await applyWorkspace({ ...second, target: project })).status, 'applied');
  assert.equal(await read('src/a.js'), 'from first\n');
  assert.equal(await read('src/b.js'), 'from second\n');
});

test('revert stops when a later change touched the same file', async t => {
  const { project, dataDir, read } = await setup(t);
  const ids = { dataDir, projectId: 'p1', ticketId: 't1', folder: project };
  const created = await createWorkspace(ids);
  await writeFile(join(created.path, 'src', 'a.js'), 'a2\n');
  await applyWorkspace({ ...ids, target: project });
  await writeFile(join(project, 'src', 'a.js'), 'owner edit\n');
  const result = await revertWorkspace({ ...ids, target: project });
  assert.deepEqual(result, { status: 'conflict', conflicts: ['src/a.js'] });
  assert.equal(await read('src/a.js'), 'owner edit\n');
});

test('oversized folders are refused and leave nothing behind', async t => {
  const { project, dataDir } = await setup(t);
  const ids = { dataDir, projectId: 'p1', ticketId: 't1', folder: project };
  await assert.rejects(
    createWorkspace({ ...ids, limits: { files: 2, bytes: 1e9 } }),
    error => error.code === 'too_large'
  );
  await assert.rejects(access(workspacePaths(dataDir, 'p1', 't1', project).root));
  await assert.rejects(access(workspacePaths(dataDir, 'p1', 't1', project).tree));
  await createWorkspace(ids);
  await assert.rejects(createWorkspace(ids), /already has a working copy/);
});

test('applying never writes through a symlinked folder in the project', async t => {
  const { dir, project, dataDir } = await setup(t);
  const ids = { dataDir, projectId: 'p1', ticketId: 't1', folder: project };
  const created = await createWorkspace(ids);
  await mkdir(join(created.path, 'out'));
  await writeFile(join(created.path, 'out', 'x.txt'), 'x\n');
  await mkdir(join(dir, 'elsewhere'));
  await symlink(join(dir, 'elsewhere'), join(project, 'out'));
  await assert.rejects(applyWorkspace({ ...ids, target: project }), /symlinked folder/);
  await assert.rejects(access(join(dir, 'elsewhere', 'x.txt')));
});

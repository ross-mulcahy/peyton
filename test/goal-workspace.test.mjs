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
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyTrackedSnapshot, scanFolder, treeFingerprint, workspacePaths } from '../lib/ticket-workspace.mjs';
import { prepareWorkspace } from '../lib/ticket-folder.mjs';
import { beginArtifacts, finishArtifacts } from '../lib/artifacts.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-cumulative-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'Source'),
    target = join(root, 'Build');
  await mkdir(join(source, 'src'), { recursive: true });
  await mkdir(target);
  const original = join(source, 'src', 'index.mjs');
  await writeFile(original, 'original', { mode: 0o751 });
  const files = await scanFolder(source);
  const project = {
    id: 'p',
    path: source,
    goalProject: true,
    initialTree: treeFingerprint(files),
    isolation: 'ticket'
  };
  const tickets = [];
  const dataDir = join(root, 'data');
  const next = async () => {
    const ticket = {
      id: 'ticket-' + tickets.length,
      workspace: 'personal',
      projectId: project.id,
      goalRunId: 'scope',
      status: 'ready',
      revision: 1,
      phases: [{ status: 'completed' }],
      questions: [],
      dependencies: tickets.length ? [tickets.at(-1).id] : []
    };
    ticket.workCopy = await prepareWorkspace({ dataDir, project, ticket, tickets });
    tickets.push(ticket);
    return ticket;
  };
  return { root, source, target, original, files, next, dataDir, tickets };
}

test('32 goal tickets inherit independent verified bytes, modes and paths without copying untracked caches', async t => {
  const { source, original, next, tickets } = await fixture(t);
  await mkdir(join(source, 'node_modules'));
  await writeFile(join(source, 'node_modules', 'cache'), Buffer.alloc(1024 * 1024));
  for (let i = 0; i < 32; i++) {
    const current = await next(),
      copy = current.workCopy.path;
    assert.equal(current.workCopy.basedOn, tickets.at(-2)?.id ?? null);
    assert.deepEqual(await readdir(copy), ['src']);
    const file = join(copy, 'src', 'index.mjs');
    assert.equal((await lstat(file)).mode & 0o777, 0o751);
    assert.equal((await lstat(file)).nlink, 1);
    assert.equal(await readFile(file, 'utf8'), i ? 'revision ' + (i - 1) : 'original');
    await writeFile(file, 'revision ' + i);
    await mkdir(join(copy, 'dist'));
    await writeFile(join(copy, 'dist', 'generated'), 'cache');
    current.status = 'review';
    current.verified = { tree: treeFingerprint(await scanFolder(copy)), revision: 1 };
  }
  assert.equal(await readFile(original, 'utf8'), 'original');
  for (const [i, ticket] of tickets.entries())
    assert.equal(await readFile(join(ticket.workCopy.path, 'src', 'index.mjs'), 'utf8'), 'revision ' + i);
});

test('stale same-size prerequisite blocks a dependent and removes only its private staging area', async t => {
  const { next, source, dataDir } = await fixture(t);
  const ticket = await next();
  ticket.status = 'review';
  ticket.verified = { tree: treeFingerprint(await scanFolder(ticket.workCopy.path)), revision: 1 };
  await writeFile(join(ticket.workCopy.path, 'src', 'index.mjs'), 'replaced');
  await assert.rejects(next(), { code: 'stale_evidence' });
  const paths = workspacePaths(dataDir, 'p', 'ticket-1', source);
  for (const path of [paths.root, paths.tree, paths.tree + '.incoming'])
    await assert.rejects(lstat(path), { code: 'ENOENT' });
  await writeFile(join(ticket.workCopy.path, 'src', 'index.mjs'), 'original');
  assert.equal((await next()).workCopy.basedOn, ticket.id);
});

test('copy rejects nonempty destinations, stale evidence, sensitive files, links and oversize inputs', async t => {
  const { source, target, original, files } = await fixture(t);
  const copy = () => copyTrackedSnapshot(source, target, files);
  const stale = join(target, 'old');
  await writeFile(stale, 'preserve');
  await assert.rejects(copy(), /empty folder/);
  assert.equal(await readFile(stale, 'utf8'), 'preserve');
  await rm(stale);
  await assert.rejects(copyTrackedSnapshot(source, target, files, { limits: { files: 1, bytes: 4 } }), {
    code: 'too_large'
  });
  const extra = join(source, 'extra');
  await symlink(original, extra);
  await assert.rejects(copy(), /links/);
  await rm(extra);
  await link(original, extra);
  await assert.rejects(copy(), /links/);
  await rm(extra);
  await writeFile(join(source, '.env'), 'sensitive');
  await assert.rejects(copy(), /non-sensitive/);
  await rm(join(source, '.env'));
  assert.deepEqual(await readdir(target), []);
  await chmod(original, 0o600);
  await assert.rejects(copy(), { code: 'stale_evidence' });
});

test('complete goal baselines exceed 2,000 files and 16 MiB, saving only changed evidence without worker events', async t => {
  const { source, root, original } = await fixture(t);
  for (let i = 0; i < 2001; i += 50)
    await Promise.all(
      Array.from({ length: 50 }, (_, j) => writeFile(join(source, 'part-' + (i + j)), Buffer.alloc(8500, 97)))
    );
  const baseline = await beginArtifacts(source, [], { goal: true });
  assert.equal(baseline.files.size, 2051);
  assert.equal(treeFingerprint(baseline.snapshot), treeFingerprint(await scanFolder(source)));
  await writeFile(join(source, 'part-2049'), 'last changed');
  await chmod(original, 0o600);
  const capture = await finishArtifacts(baseline, [], join(root, 'output'));
  assert.deepEqual(capture.goalChange.paths, ['part-2049', 'src/index.mjs']);
  assert.deepEqual(
    capture.artifacts.filter(a => a.kind === 'file').map(a => a.path),
    capture.goalChange.paths
  );
  assert.equal(capture.goalChange.after, treeFingerprint(await scanFolder(source)));
  assert.equal(
    capture.artifacts.some(a => a.path === 'part-100'),
    false
  );
});

test('goal capture refuses missing evidence and links introduced during execution', async t => {
  const { source, root, original } = await fixture(t);
  const baseline = await beginArtifacts(source, [], { goal: true });
  const capture = () => finishArtifacts(baseline, [], join(root, 'output'));
  await symlink(original, join(source, 'link'));
  await assert.rejects(capture(), /links/);
  await rm(join(source, 'link'));
  await writeFile(original, Buffer.alloc(4 * 1024 * 1024 + 1));
  await assert.rejects(capture(), /cannot be captured in full/);
});

test('goal capture rejects a change beyond the evidence cap before leaving partial artifacts', async t => {
  const { root, source } = await fixture(t);
  const baseline = await beginArtifacts(source, [], { goal: true });
  for (let i = 0; i < 41; i++) await writeFile(join(source, 'new-' + i), 'small');
  const output = join(root, 'output');
  await assert.rejects(finishArtifacts(baseline, [], output), /cannot be captured in full/);
  await assert.rejects(lstat(output), { code: 'ENOENT' });
});

test('a symlinked ticket parent cannot redirect preparation or cleanup into another directory', async t => {
  const { root, next, target } = await fixture(t);
  await symlink(target, join(root, '.peyton-tickets'));
  await assert.rejects(next(), /symbolic link/);
  assert.deepEqual(await readdir(target), []);
});

test('stable snapshot fingerprints include paths sharing names with object properties', async t => {
  const { source, target } = await fixture(t);
  for (const name of ['__proto__', 'constructor', 'toString']) await writeFile(join(source, name), name);
  const files = await scanFolder(source, { goal: true });
  assert.equal(Object.keys(files).length, 4);
  const copied = await copyTrackedSnapshot(source, target, files);
  assert.deepEqual(copied.files, files);
  assert.equal(await readFile(join(target, '__proto__'), 'utf8'), '__proto__');
});

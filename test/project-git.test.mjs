import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, rm, symlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { projectSourceCommit } from '../lib/project-git.mjs';
const exec = promisify(execFile);
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-git-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'App.swift'), '// synthetic source\n');
  return {
    root,
    project: {
      path: root,
      folderAccess: { mode: 'read-write', path: root },
      testProfile: { sources: ['App.swift', 'secrets.json', '.env'] }
    }
  };
}
test('app-owned Git creates a nested source-only repository with no credentials, outputs, hooks or remote', async t => {
  const { root, project } = await fixture(t);
  await writeFile(join(root, '.env'), 'SYNTHETIC_SECRET=hidden');
  await writeFile(join(root, 'secrets.json'), 'private');
  await mkdir(join(root, 'build'));
  await writeFile(join(root, 'build', 'App.swift'), 'Generated');
  const first = await projectSourceCommit(project, { runId: 'synthetic', stage: 'before' });
  assert.equal(first.status, 'committed');
  assert.equal(first.commit.length, 40);
  const git = (...args) => exec('/usr/bin/git', args, { cwd: root });
  assert.equal((await git('ls-files')).stdout.trim(), 'App.swift');
  assert.equal((await git('remote')).stdout, '');
  await writeFile(join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ntouch HOOK_RAN\n', { mode: 0o700 });
  await writeFile(join(root, 'App.swift'), '// changed\n');
  const next = await projectSourceCommit(project, { runId: 'synthetic', stage: 'after' });
  assert.equal(next.status, 'committed');
  assert.notEqual(first.commit, next.commit);
  await assert.rejects(readFile(join(root, 'HOOK_RAN')));
  assert.equal((await projectSourceCommit(project)).status, 'unchanged');
});
test('a parent repository is not used; existing user repositories and staged edits are preserved', async t => {
  const { root, project } = await fixture(t);
  await exec('/usr/bin/git', ['init', root]);
  assert.equal((await projectSourceCommit(project)).status, 'external');
  assert.equal((await exec('/usr/bin/git', ['ls-files'], { cwd: root })).stdout, '');
  const child = join(root, 'nested');
  await mkdir(child);
  await writeFile(join(child, 'App.swift'), '// nested');
  const p = { ...project, path: child, folderAccess: { mode: 'read-write', path: child } };
  assert.equal((await projectSourceCommit(p)).status, 'committed');
  await writeFile(join(child, 'App.swift'), '// staged');
  await exec('/usr/bin/git', ['add', '--force', 'App.swift'], { cwd: child });
  assert.equal((await projectSourceCommit(p)).status, 'deferred');
  assert.ok((await exec('/usr/bin/git', ['diff', '--cached'], { cwd: child })).stdout.includes('staged'));
});
test('source snapshots require exact folder authorization, reject symlinks and potential credentials', async t => {
  const { root, project } = await fixture(t);
  assert.equal(
    (await projectSourceCommit({ ...project, folderAccess: { mode: 'read-only' } })).status,
    'not_configured'
  );
  await symlink('/etc/hosts', join(root, 'Link.swift'));
  project.testProfile.sources.push('Link.swift');
  const first = await projectSourceCommit(project);
  assert.equal(first.files.includes('Link.swift'), false);
  await writeFile(join(root, 'App.swift'), '-----BEGIN PRIVATE KEY-----');
  assert.equal((await projectSourceCommit(project)).status, 'deferred');
});

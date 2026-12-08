import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateBuild } from '../scripts/update-build.mjs';
import { readBuildInfo } from '../lib/build-info.mjs';
test('builds increment for source updates and semantic releases, and unchanged restarts retain their number', async t => {
  const root = await mkdtemp(join(tmpdir(), 'peyton-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['lib', 'public', 'scripts']) await mkdir(join(root, dir));
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '0.1.0' }));
  await writeFile(join(root, 'server.mjs'), 'initial');
  await writeFile(join(root, 'public', 'app.js'), 'initial');
  assert.equal(readBuildInfo(root).build, 0);
  const first = await updateBuild(root, () => new Date('2026-12-04T10:00:00Z'));
  assert.equal(first.build, 1);
  assert.equal((await updateBuild(root)).build, 1);
  assert.deepEqual(readBuildInfo(root), first);
  await writeFile(join(root, 'public', 'app.js'), 'updated');
  const second = await updateBuild(root);
  assert.equal(second.build, 2);
  assert.notEqual(second.sourceSha256, first.sourceSha256);
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '0.2.0' }));
  const third = await updateBuild(root);
  assert.equal(third.build, 3);
  assert.equal(third.version, '0.2.0');
  const history = JSON.parse(await readFile(join(root, 'build-history.json'), 'utf8'));
  assert.deepEqual(
    history.map(info => info.build),
    [1, 2, 3]
  );
});

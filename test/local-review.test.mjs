import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { beginArtifacts, finishArtifacts } from '../lib/artifacts.mjs';
import { collectChange } from '../lib/code-review.mjs';
import { localWorkerOptions } from '../lib/workers.mjs';

test('AU-40 diff against the real pre-run copy without Git, preserve new tests and never claim a complete regression baseline', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-review-copy-'))),
    folder = join(root, 'copy');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(folder);
  const filler = 'unchanged source line\n'.repeat(2200);
  await writeFile(join(folder, 'app.py'), filler + 'value = 1\n');
  await writeFile(join(folder, '.env'), 'private');
  await writeFile(join(root, 'outside.py'), 'outside');
  await symlink('../outside.py', join(folder, 'link.py'));
  const baseline = await beginArtifacts(folder, ['app.py', 'link.py', '../outside.py', '.env', 'absent.py']);
  assert.equal(baseline.git, false);
  assert.deepEqual([...baseline.files.keys()], ['app.py']);
  await writeFile(join(folder, 'app.py'), filler + 'value = 2\n');
  await writeFile(join(folder, 'test_app.py'), 'def test_value(): assert value == 2\n');
  const id = randomUUID();
  const capture = await finishArtifacts(
    baseline,
    [{ type: 'file_change', changes: [{ path: 'app.py' }, { path: 'test_app.py' }] }],
    join(root, 'runs', id),
    new AbortController().signal,
    { regression: true }
  );
  assert.equal(capture.regressionBaseline.complete, false);
  const change = await collectChange(root, [{ id, ...capture }]);
  assert.match(change.text, /-value = 1\n\+value = 2/);
  assert.match(change.text, /assert value == 2/);
  assert.ok(change.text.length < 600);
  assert.equal(change.truncated, false);
  assert.doesNotMatch(change.text, /private|outside/);
});

test('AU-40 limit unrelated host tools only on isolated local L4 work', () => {
  const project = { autonomy: 'L4', isolation: 'ticket', projectFolder: '/base', testProfile: { enabled: true } };
  const run = { type: 'execute', queueId: 'q', context: { project } };
  const opts = localWorkerOptions(run);
  assert.deepEqual(
    localWorkerOptions({
      ...run,
      context: { project: { ...project, localWorkers: true, testProfile: { native: {} } } }
    }),
    opts
  );
  assert.ok(opts.includes('features.plugins=false'));
  assert.ok(opts.includes('tool_output_token_limit=2500'));
  assert.ok(!opts.includes('features.shell_tool=false'));
  assert.deepEqual(localWorkerOptions({ ...run, type: 'review' }), opts);
  for (const override of [
    { queueId: null },
    { type: 'scope' },
    { type: 'decision' },
    { context: { project, projectOperation: {} } }
  ])
    assert.deepEqual(localWorkerOptions({ ...run, ...override }), []);
  for (const override of [
    { isolation: 'shared' },
    { autonomy: 'L3' },
    { permissions: [{}] },
    { documentation: ['tool'] },
    { testProfile: { enabled: true, browser: {} } },
    { testProfile: { enabled: true, native: {} } }
  ]) {
    assert.deepEqual(localWorkerOptions({ ...run, context: { project: { ...project, ...override } } }), []);
  }
});

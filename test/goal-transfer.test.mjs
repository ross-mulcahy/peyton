import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm, realpath, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createStore } from '../lib/store.mjs';
import { transferGoal } from '../lib/goal-transfer.mjs';
import { acquireServerLock } from '../lib/server/lock.mjs';
import { scanFolder, treeFingerprint } from '../lib/ticket-workspace.mjs';

test('offline handoff verifies the actual app, fences the author, and preserves pending work without authority', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-transfer-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const space = name => {
    const dataDir = join(root, name, 'data'),
      goalRoot = join(root, name, 'builds');
    createStore(dataDir).close();
    return { dataDir, goalRoot };
  };
  const from = space('original'),
    to = space('recipient'),
    other = space('other');
  const id = randomUUID(),
    runId = randomUUID(),
    at = new Date().toISOString();
  const build = join(from.goalRoot, id, 'Build');
  await mkdir(join(build, 'web'), { recursive: true });
  await writeFile(join(build, 'web/index.html'), '<button data-testid="go" onclick="this.textContent=2">Show</button>');
  await writeFile(join(build, 'README.md'), 'Open web/index.html');
  const unit =
    "require('node:test')('entry',()=>require('node:assert').match(require('node:fs').readFileSync('web/index.html','utf8'),/Show/));";
  await writeFile(join(build, 'app.test.js'), unit);
  await writeFile(
    join(build, 'peyton.browser.json'),
    JSON.stringify({
      steps: [
        { action: 'click', testId: 'go' },
        { action: 'text', testId: 'go', value: '2' }
      ]
    })
  );
  const hash = treeFingerprint(await scanFolder(build, { goal: true, exact: true }));
  const db = createStore(from.dataDir);
  db.put('projects', {
    id,
    workspace: 'personal',
    name: 'Show two',
    goalProject: true,
    goalApi: true,
    goalSelfHosted: true,
    goalWeb: true,
    goalPersistent: true,
    goalRuntime: 'node',
    brief: 'Show the value.',
    createdAt: at,
    path: join(from.goalRoot, id, 'Source'),
    privateNote: 'local-only'
  });
  const settings = 'local_settings',
    key = 'goal-care:' + id;
  db.put(settings, {
    id: 'autopilot:' + id,
    projectId: id,
    runId,
    status: 'finished',
    delivery: {
      hash,
      path: build,
      receipts: [{ tree: hash }],
      tests: { status: 'observed', count: 1 },
      viewports: ['desktop', 'mobile']
    }
  });
  const feature = {
    id: randomUUID(),
    kind: 'feature',
    priority: 2,
    target: 'workflowCompletion',
    title: 'Explain the answer',
    reason: 'Help with arithmetic',
    acceptance: 'Display a sum.',
    queuedAt: at
  };
  db.put(settings, {
    id: key,
    enabled: true,
    startedAt: at,
    incidentAt: at,
    attempt: runId,
    roadmapAt: at,
    roadmap: true,
    roadmapStatus: 'planned',
    continuous: true,
    cycleCount: 2,
    dryCycles: 0,
    targetAt: at,
    productSignal: { secret: 'local-only' },
    architectureBaseline: { at, statements: 240 },
    grant: { private: 'local-only' },
    journey: { secret: 'local-only' },
    backlog: [{ ...feature, extra: 'local-only' }],
    history: [{ detail: 'local-only' }]
  });
  db.close();
  const lock = acquireServerLock(from.dataDir);
  await assert.rejects(transferGoal(from, 'target', []), /already running/);
  await unlink(lock);
  const { target } = await transferGoal(to, 'target', []);
  const dir = join(root, 'handoff');
  const { sha256 } = await transferGoal(from, 'send', [id, target, dir]);
  const origin = createStore(from.dataDir);
  assert.equal(origin.get('projects', id).goalHandedOff, true);
  assert.equal(origin.get(settings, key).handedOff, target);
  origin.close();
  const manifest = await readFile(join(dir, 'ownership.json'), 'utf8');
  assert.ok(!manifest.includes('local-only') && !manifest.includes(root));
  const different = await transferGoal(other, 'target', []);
  await assert.rejects(
    transferGoal(from, 'send', [id, different.target, join(root, 'another')]),
    /already transferred/
  );
  const retry = await transferGoal(from, 'send', [id, target, join(root, 'retry')]);
  assert.equal(retry.sha256, sha256);
  await assert.rejects(transferGoal(other, 'receive', [dir, sha256]), /Wrong coordinator/);
  await assert.rejects(transferGoal(to, 'adopt', [dir, sha256]), /Wrong coordinator/);
  await assert.rejects(transferGoal(to, 'receive', [dir, 'f'.repeat(64)]), /digest mismatch/);
  const receive = () => transferGoal(to, 'receive', [dir, sha256]);
  const path = join(dir, 'Build/app.test.js');
  await writeFile(path, 'changed');
  await assert.rejects(receive(), /fingerprint mismatch/);
  await writeFile(path, unit);
  const result = await receive();
  assert.equal(result.hash, hash);
  assert.equal(result.tests, 1);
  assert.deepEqual(result.viewports, ['desktop', 'mobile']);
  await assert.rejects(receive(), /already present/);
  assert.deepEqual((await readdir(join(to.goalRoot, id))).sort(), ['Build', 'Source']);
  const final = createStore(to.dataDir);
  const care = final.get(settings, key);
  assert.equal(care.startedAt, at);
  assert.equal(care.incidentAt, at);
  assert.equal(care.attempt, runId);
  assert.equal(care.roadmapAt, at);
  assert.equal(care.continuous, true);
  assert.equal(care.cycleCount, 2);
  assert.equal(care.targetAt, at);
  assert.equal(care.productSignal, undefined);
  assert.deepEqual(care.architectureBaseline, { at, statements: 240 });
  assert.equal(care.grant, undefined);
  assert.equal(care.journey, undefined);
  assert.deepEqual(care.backlog, [feature]);
  assert.equal(final.get('projects', id).path, join(to.goalRoot, id, 'Source'));
  final.close();
});

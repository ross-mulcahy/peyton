import test from 'node:test';
import assert from 'node:assert/strict';
import { implementationFocus, beforeEditLimit } from '../lib/implementation-focus.mjs';
import { localWorkerOptions } from '../lib/workers.mjs';
import { workerYielded, ticketBudgetReason, explorationReason } from '../lib/mission-budget.mjs';

const project = { id: 'p', path: '/tree', localWorkers: true, testProfile: { sources: ['stock.py', 'tokens.py'] } };
const ticket = { id: 't', revision: 2, acceptance: '1) Store rows 2) Find rows 3) Purge rows' };
const sha = 'a'.repeat(40);
const run = {
  phaseId: 'build',
  context: { project, ticket },
  unit: { index: 0, files: ['test_draft.py'], sha, parentId: 'edit' },
  allowEdits: true
};
const plan = { from: 'edit', sha };
const check = {
  type: 'verification',
  ticketId: 't',
  projectId: 'p',
  phaseId: 'build',
  revision: 2,
  postBuild: { buildRunId: 'edit', checkpoint: { sha } },
  report: {
    checks: [
      { passed: false, failure: { tests: ['test_rows'], locations: ['stock.py:2'] }, logTail: 'never replay logs' }
    ]
  }
};
const snapshot = {
  files: new Map(
    Object.entries({
      'stock.py': 'class Stock:\n    def store(self):\n        return []',
      'test_draft.py': 'def test_rows():\n    assert Stock().store() == [1]\n    password="sensitive-value"',
      'tokens.py': 'def store(): return "private"',
      'unrelated.py': 'def store(): return "out of scope"'
    }).map(([key, text]) => [key, { bytes: Buffer.from(text) }])
  )
};
test('draft tests and source from pinned paths survive a redirect with no stored code or raw output', () => {
  const old = {
    id: 'edit',
    sourceCheckpoint: { sha },
    activityLedger: { commands: [{ command: 'head stock.py', exitCode: 0 }] }
  };
  const focus = implementationFocus(
    run,
    plan,
    snapshot,
    [old, check],
    [
      { path: 'test_draft.py', ranges: [[1, 2]] },
      { path: 'unrelated.py', whole: 1 }
    ]
  );
  assert.deepEqual(focus.receipt.tests, ['test_rows']);
  assert.deepEqual(
    focus.receipt.reads.map(r => r.path),
    ['test_draft.py', 'stock.py']
  );
  assert.match(JSON.stringify(focus.evidence), /assert Stock/);
  assert.match(JSON.stringify(focus.evidence), /return \[\]/);
  assert.doesNotMatch(JSON.stringify(focus), /never replay|out of scope|private|unrelated|sensitive-value|password/);
  assert.doesNotMatch(JSON.stringify(focus.receipt), /assert Stock|return \[\]/);
  const stale = implementationFocus(run, { ...plan, sha: 'b'.repeat(40) }, snapshot, [old, check]);
  assert.deepEqual(stale.receipt.tests, []);
  assert.deepEqual(stale.receipt.reads, []);
});
test('one narrow lookup is permitted, broad or repeated discovery redirects and only the recovery has no shell', () => {
  const narrow = { completed: 1, reads: [{ requested: 80 }], outputBytes: 240 };
  assert.equal(beforeEditLimit(narrow), undefined);
  for (const change of [
    { completed: 2 },
    { reads: [{ requested: 81 }] },
    { reads: [{ whole: 1 }] },
    { outputBytes: 6001 }
  ])
    assert.match(beforeEditLimit({ ...narrow, ...change }), /Edit required/);
  assert.match(beforeEditLimit(narrow, true), /patch-only/);
  assert.ok(!localWorkerOptions(run).includes('features.shell_tool=false'));
  for (const option of ['features.shell_tool=false', 'features.unified_exec=false'])
    assert.ok(localWorkerOptions({ ...run, patchOnly: true }).includes(option));
});
test('a scoped discovery stop can yield a checkpoint independently of a token stop or user pause', () => {
  const stopped = { ...run, status: 'cancelled', error: explorationReason };
  assert.ok(workerYielded(stopped));
  assert.ok(workerYielded({ ...stopped, unit: null, error: ticketBudgetReason }));
  assert.ok(!workerYielded({ ...stopped, unit: null }));
  assert.ok(!workerYielded({ ...stopped, error: 'Paused by you.' }));
  assert.ok(!workerYielded({ ...stopped, status: 'failed' }));
});
import { observedEdit } from '../lib/implementation-focus.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { writeFile, symlink, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
test('only changed local code can release the edit gate', async t => {
  const { dir } = await temporaryWorkspace(t, 'peyton-edit-');
  const root = await realpath(dir),
    folder = join(root, 'copy');
  await mkdir(folder);
  const file = join(folder, 'stock.py');
  const changed = path => observedEdit(snapshot, folder, [{ path }]);
  await writeFile(file, snapshot.files.get('stock.py').bytes);
  assert.equal(changed('stock.py'), false);
  await writeFile(file, '   ');
  assert.equal(changed('stock.py'), false);
  await writeFile(join(root, 'outside.py'), 'a=1');
  await symlink(join(root, 'outside.py'), join(folder, 'redirect.py'));
  for (const path of ['../outside.py', 'redirect.py', 'absent.py']) assert.equal(changed(path), false);
  await writeFile(file, 'items=[]');
  assert.equal(changed(file), true);
});

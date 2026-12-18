import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { repository, collectSource } from '../lib/source-repository.mjs';
import { proveRegression } from '../lib/controlled-regression.mjs';
import { productionRepair } from '../lib/production-repair.mjs';

const script = `import unittest
from board import save
class Test(unittest.TestCase):
    def test_export(self):
        row={'title':'Board'}
        extra={'other':'not-public','debug':1}
        item=save(dict(row,**extra))
        for key in extra:
            with self.subTest(key=key):
                self.assertNotIn(key,item)
        self.assertEqual(item,row)
`;
const fixed = "def save(row):return {'title':row['title']}\n";
const broken = 'def save(row):return dict(row)\n';
async function fixture(t, source = false) {
  const { dir } = await temporaryWorkspace(t, 'peyton-proof-');
  const root = join(dir, 'root'),
    dataDir = join(dir, 'data');
  await mkdir(root);
  await mkdir(dataDir);
  const repo = await repository(dataDir, 'p');
  await writeFile(join(root, 'board.py'), source ? fixed : broken);
  await writeFile(
    join(root, 'test_board.py'),
    source ? script : script.split('        for key')[0] + '        self.assertEqual(item,row)\n'
  );
  const priorSha = await repo.commit('workspace', await collectSource(root, dataDir), 'Parent');
  await writeFile(join(root, 'board.py'), broken);
  await writeFile(join(root, 'test_board.py'), script);
  const snapshot = await collectSource(root, dataDir);
  const sha = await repo.commit('workspace', snapshot, 'Synthetic');
  const production = {
    file: 'test_board.py',
    lines: [10, 11],
    assertions: 3,
    priorSha,
    ...(source ? { source: 'board.py' } : {})
  };
  const testProfile = {
    sources: ['board.py', 'test_board.py'],
    commands: [{ name: 'Suite', kind: 'test', argv: ['/usr/bin/python3', '-m', 'unittest'] }]
  };
  const run = {
    projectId: 'p',
    allowEdits: true,
    unit: { sha },
    context: { project: { localWorkers: true, testProfile, path: root } },
    unitBudget: { failure: { name: 'Suite', tests: ['test_export'], production } }
  };
  const replay = () => proveRegression({ dataDir }, run, snapshot, new AbortController().signal);
  return { root, run, replay, snapshot, dataDir };
}
test(
  'AU-121/122 controlled replay freezes tests and admits only the traced source change',
  { skip: process.platform !== 'darwin' },
  async t => {
    const { root, run, replay, snapshot, dataDir } = await fixture(t);
    run.diagnosis = await replay();
    assert.deepEqual(run.diagnosis.affected, [10, 10, 11]);
    assert.ok(!JSON.stringify(run.diagnosis).includes('not-public'));
    const patch = (files, guard = () => {}) =>
      productionRepair(dataDir, run, snapshot, root, guard, async dir => {
        assert.notEqual(root, dir);
        for (const [path, content] of Object.entries(files)) await writeFile(join(dir, path), content);
        return { outcome: 'completed' };
      });
    const edit = { 'board.py': fixed };
    for (const files of [
      {},
      { 'test_board.py': '' },
      { ...edit, 'test_board.py': script + '\n' },
      { ...edit, 'other.py': 'x=0' }
    ]) {
      await assert.rejects(patch(files), /frozen/);
      assert.equal((await collectSource(root, dataDir)).hash, snapshot.hash);
    }
    let calls = 0;
    await assert.rejects(
      patch(edit, () => {
        if (++calls === 3) throw new Error('Paused');
      }),
      /Paused/
    );
    assert.equal((await collectSource(root, dataDir)).hash, snapshot.hash);
    await patch(edit);
    assert.equal(await readFile(join(root, 'test_board.py'), 'utf8'), script);
    assert.equal(await readFile(join(root, 'board.py'), 'utf8'), fixed);
    await assert.rejects(patch(edit), /frozen/);
  }
);
test(
  'AU-121 production-only regression requires the identical test to pass on its Git parent',
  { skip: process.platform !== 'darwin' },
  async t => {
    const { run, replay } = await fixture(t, true);
    const proof = await replay();
    assert.equal(proof.experiment, 'prior-source');
    assert.deepEqual(proof.locations, [['board.py', 1]]);
    run.unitBudget.failure.production.assertions = 1;
    await assert.rejects(replay(), /isolate/);
  }
);

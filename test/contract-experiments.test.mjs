import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { collectSource, repository } from '../lib/source-repository.mjs';
import {
  compareContracts,
  extendExpectation,
  extendProjection,
  publishContract
} from '../lib/contract-experiments.mjs';
import { contractConflict } from '../lib/contract-recovery.mjs';

const file = 'test_board.py',
  source = 'board.py';
const prior = `def store(rows):
    return [dict(row) for row in rows]
`;
const current = `def store(rows):
    columns = ('id', 'label')
    return [{k:row[k] for k in columns} for row in rows]
`;
const suite = `import unittest
from board import store
class Tests(unittest.TestCase):
    def test_public(self):
        expected = [{'id':1,'label':'desk'}]
        data = store([dict(expected[0], edition=7, internal=True)])
        self.assertNotIn('internal',data[0])
        self.assertEqual(data, expected)
    def test_roundtrip(self):
        records = [{'id':1,'label':'desk','edition':7}]
        self.assertEqual(records[0]['edition'],7)
        self.assertEqual(store(records),records)
    def test_complete(self):
        records = [{'id':2,'label':'desk','edition':8}]
        self.assertEqual(store(records),records)
`;
const conflict = { file, source, test: 'test_public', line: 8, protectedLines: [7] };
const fact = { key: 'edition', fields: ['id', 'label'], expected: 7 };
test('AU-125 expectation change preserves the comparison, actual operand, other assertions and fixture', () => {
  const corrected = extendExpectation(suite, conflict, fact);
  const before = suite.split('\n'),
    after = corrected.split('\n');
  assert.equal(after.length, before.length);
  assert.deepEqual(
    after.filter((s, i) => s !== before[i]),
    ['        self.assertEqual(data, [{**row, "edition": 7} for row in expected])']
  );
  assert.throws(() => extendExpectation(suite, { ...conflict, protectedLines: [8] }, fact));
  assert.throws(() => extendExpectation(suite.replace('data, expected', 'data, data[0]'), conflict, fact));
  assert.throws(() => extendProjection(current, fact, 'store rows'));
  assert.throws(() => extendProjection(current + current, fact, 'edition'));
  assert.throws(() => extendProjection(current, { ...fact, key: 'token' }, 'token'));
});
test('AU-126 only a linked controlled regression can reopen a later contradictory failure', () => {
  const ids = { ticketId: 't', projectId: 'p', phaseId: 'phase', revision: 3 };
  const prev = { ...ids, id: 'prev', sourceCheckpoint: { sha: 'parent' } };
  const original = {
    ...ids,
    id: 'check',
    type: 'verification',
    status: 'failed',
    postBuild: { buildRunId: prev.id, checkpoint: { sha: 'parent' } },
    report: {
      checks: [{ name: 'suite', tests: { count: 3 }, passed: false, failure: { tests: ['test_public'], failures: 2 } }]
    }
  };
  const project = {
    testProfile: {
      sources: [source],
      commands: [{ name: 'suite', kind: 'test', argv: ['/usr/bin/python3', '-m', 'unittest'] }]
    }
  };
  const build = {
    ...ids,
    context: { project },
    unit: { sha: 'parent', parentId: 'prev', frozenTests: { [file]: 'hash' } },
    unitBudget: {
      checkId: 'check',
      failure: { production: { file }, tests: ['test_public'], name: 'suite', observed: 3 }
    },
    diagnosis: {
      sha: 'parent',
      experiment: 'extra-fields',
      strategy: 'production',
      comparison: 'residual',
      reproduced: true,
      affected: [7],
      residual: [8],
      locations: [[source, 1]]
    }
  };
  const check = { report: { productionSource: source, managedSource: 'snapshot' } };
  const base = { name: 'suite', observed: 3, kind: 'test', tests: ['test_roundtrip', 'test_complete'] };
  const compare = () =>
    contractConflict([prev, original], build, check, base, {
      errors: 0,
      failures: 2,
      total: 3,
      cause: 'assertion failed'
    });
  assert.deepEqual(compare(), { ...conflict, parent: 'parent' });
  original.revision = 4;
  assert.equal(compare(), undefined);
  original.revision = 3;
  build.diagnosis.residual = [7];
  assert.equal(compare(), undefined);
  build.diagnosis.residual = [8];
  base.tests[0] = 'test_public';
  assert.equal(compare(), undefined);
});
test(
  'AU-127/128 compare a source-only fix and a corrected expectation, prove negative control and roll back interrupted promotion',
  { skip: process.platform !== 'darwin' },
  async t => {
    const { dir } = await temporaryWorkspace(t, 'peyton-contract-');
    const root = join(dir, 'root'),
      dataDir = join(dir, 'data');
    await mkdir(root);
    await mkdir(dataDir);
    const repo = await repository(dataDir, 'p');
    await writeFile(join(root, file), suite);
    await writeFile(join(root, source), prior);
    const parent = await repo.commit('workspace', await collectSource(root, dataDir), 'Parent');
    await writeFile(join(root, source), current);
    const snapshot = await collectSource(root, dataDir);
    const sha = await repo.commit('workspace', snapshot, 'Current');
    const testProfile = {
      sources: [source],
      commands: [{ kind: 'test', name: 'Suite', argv: ['/usr/bin/python3', '-B', '-m', 'unittest', '-v'] }]
    };
    const run = {
      projectId: 'p',
      allowEdits: true,
      unit: { sha, frozenTests: { [file]: snapshot.files.get(file).hash } },
      context: {
        ticket: { requirements: 'Keep edition in exported rows' },
        project: { localWorkers: true, testProfile }
      },
      unitBudget: {
        failure: {
          name: 'Suite',
          observed: 3,
          tests: ['test_roundtrip', 'test_complete'],
          conflict: { ...conflict, parent }
        }
      }
    };
    const options = { dataDir, run, snapshot, signal: new AbortController().signal, guard: () => {}, record: () => {} };
    const { receipt, edits } = await compareContracts(options);
    assert.deepEqual(
      receipt.attempts.map(a => [a.count, a.passed]),
      [
        [3, false],
        [3, true]
      ]
    );
    assert.equal(receipt.negativeControl, true);
    assert.equal((await collectSource(root, dataDir)).hash, snapshot.hash);
    let calls = 0;
    await assert.rejects(
      publishContract(root, dataDir, snapshot, edits, () => {
        if (++calls === 3) throw Error('Paused');
      }),
      /Paused/
    );
    assert.equal((await collectSource(root, dataDir)).hash, snapshot.hash);
    await publishContract(root, dataDir, snapshot, edits, () => {});
    assert.equal(await readFile(join(root, file), 'utf8'), extendExpectation(suite, conflict, fact));
    await assert.rejects(
      publishContract(root, dataDir, snapshot, edits, () => {}),
      /safe correction/
    );
    run.unit.frozenTests[file] = 'stale';
    await assert.rejects(compareContracts(options), /safe correction/);
  }
);

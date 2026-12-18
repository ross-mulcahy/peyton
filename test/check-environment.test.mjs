import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir } from 'node:fs/promises';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { checkFailure, failureSummary } from '../lib/check-failure.mjs';
import { compareEnvironments } from '../lib/check-environment.mjs';
import { checkLocations, implementationContext } from '../lib/repair-diagnosis.mjs';
import { localWorkerOptions } from '../lib/workers.mjs';

const log =
  'FAIL: test_output (Unit)\nAssertionError: Error raised at top level: main.(unknown context at $100abcdef).OutputGuard.Refusal.invalidPath("private data")\nRan 12 tests in 0.1s\nFAILED (failures=1)';
const failed = { passed: false, exitCode: 1, log };
const failure = { ...checkFailure({ kind: 'test', exitCode: 1 }, log), step: 0 };

test('nested diagnostics keep the type and case without messages or runtime addresses', () => {
  assert.equal(failure.exception, 'OutputGuard.Refusal.invalidPath');
  assert.match(failureSummary(failure), /Refusal.invalidPath/);
  assert.doesNotMatch(JSON.stringify(failure), /private data|100abcdef/);
  for (const name of ['OutputGuard.APIKey', 'FileError.secret', 'FileError.path.token', 'FileError.0123456789abcdef']) {
    assert.equal(
      checkFailure({ kind: 'test', exitCode: 1 }, log.replace(failure.exception, name)).exception,
      undefined
    );
  }
  assert.equal(checkFailure({ kind: 'test' }, 'Caused by: ValueError: confidential').exception, 'ValueError');
});

async function fixture(t, results) {
  const { dir } = await temporaryWorkspace(t, 'peyton-env-');
  const outputs = [];
  const opts = {
    dir,
    guard: () => {},
    signal: new AbortController().signal,
    alternateRoot: dir,
    checkout: async root => {
      await mkdir(root);
    },
    failure,
    command: { kind: 'test', argv: ['test'], timeoutSeconds: 150 },
    run: async (argv, { output, timeoutSeconds }) => {
      assert.deepEqual(argv, ['test']);
      assert.equal(timeoutSeconds, 120);
      outputs.push(output);
      return results.shift();
    }
  };
  return { opts, outputs };
}
test('environment-only pass requires equivalent observed coverage and is never a verification receipt', async t => {
  for (const [count, sensitive] of [
    [12, true],
    [11, false],
    [0, false]
  ]) {
    const { opts, outputs } = await fixture(t, [failed, { passed: true, exitCode: 0, log: count + ' passed' }]);
    const evidence = await compareEnvironments(opts);
    assert.equal(evidence.comparison.outputSensitive, sensitive);
    assert.equal(evidence.comparison.temporary.status, 'reproduced');
    assert.equal(evidence.comparison.alternate.status, sensitive ? 'passed' : 'inconclusive');
    assert.equal(evidence.passed, undefined);
    assert.equal(new Set(outputs).size, 2);
    for (const path of outputs) {
      assert.ok(!JSON.stringify(evidence).includes(path));
      await assert.rejects(access(path), { code: 'ENOENT' });
    }
  }
});
test('a different primary failure, a passing replay or a changed guard stops before dispatch', async t => {
  for (const result of [
    { passed: true, exitCode: 0, log: '12 passed' },
    { ...failed, log: log.replace('invalidPath', 'other') },
    { ...failed, log: log.replace('test_output', 'test_other') },
    { ...failed, error: 'Timed out' }
  ]) {
    const { opts, outputs } = await fixture(t, [result]);
    await assert.rejects(compareEnvironments(opts), /did not reproduce/);
    assert.equal(outputs.length, 1);
  }
  const { opts, outputs } = await fixture(t, []);
  await assert.rejects(
    compareEnvironments({
      ...opts,
      guard: () => {
        throw Error('changed');
      }
    }),
    /changed/
  );
  assert.equal(outputs.length, 0);
});
test('focused excerpts include the failing guard and fixture without unrelated functions or secrets', () => {
  const texts = {
    'Gate.swift': 'func choose() {\nthrow Refusal.invalidPath\n}\nlet password = "hidden"',
    'test_output.swift': 'let value = raw.resolvingSymlinksInPath()',
    'Other.swift': 'func unrelated() {}'
  };
  const snapshot = { files: new Map(Object.entries(texts).map(([k, v]) => [k, { bytes: Buffer.from(v) }])) };
  const locations = checkLocations(snapshot, Object.keys(texts), { ...failure, comparison: { outputSensitive: true } });
  const focus = implementationContext(snapshot, { locations }, { index: [], excerpts: [], failedCheck: failure });
  assert.equal(focus.focused, true);
  assert.match(JSON.stringify(focus), /throw Refusal.invalidPath/);
  assert.match(JSON.stringify(focus), /resolvingSymlinks/);
  assert.doesNotMatch(JSON.stringify(focus), /unrelated|hidden|password/);
  assert.ok(
    localWorkerOptions({
      verificationRepair: 'p',
      focusedRepair: true,
      allowEdits: true,
      tokenAllowance: 100000,
      context: { project: { localWorkers: true } }
    }).includes('tool_output_token_limit=1200')
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFailure, failureSummary } from '../lib/check-failure.mjs';
import { checkProgress, recovery, ancestors } from '../lib/repair-progress.mjs';
import { checkLocations } from '../lib/repair-diagnosis.mjs';
import { connectorProbe } from '../lib/connector-compatibility.mjs';

test('failure evidence is bounded and keeps test names and locations without raw logs or user directories', () => {
  const log =
    'FAIL: test_folder (Suite)\n  File "/private/tmp/owner/project/test_suite.py", line 38\nAssertionError: NSCocoaErrorDomain Code=513 token=fictional\nRan 9 tests in 0.1s\nFAILED (failures=1)\n' +
    'x'.repeat(3000);
  const check = { kind: 'test', exitCode: 1 };
  const failure = checkFailure(check, log);
  assert.equal(failure.repairable, true);
  assert.deepEqual(failure.tests, ['test_folder']);
  assert.deepEqual(failure.locations, ['test_suite.py:38']);
  assert.match(failureSummary(failure), /1 of 9 tests failed.*PEYTON_TEST_OUTPUT_DIR/);
  assert.doesNotMatch(JSON.stringify(failure), /owner|fictional|private|token=/);
  assert.equal(checkFailure({ ...check, error: 'Timed out' }, log).repairable, false);
  assert.equal(checkFailure(check, 'network error').repairable, false);
  assert.equal(
    checkFailure({ kind: 'build', exitCode: 1 }, 'Product.swift:101:3: error: type mismatch').repairable,
    true
  );
});

test('one-shot and scoped handshakes must match fresh host requests, binding and build', () => {
  const probe = connectorProbe('/synthetic/workspace');
  assert.equal(probe.env.PEYTON_TEST_ROOT, '/synthetic/workspace');
  const frames = JSON.parse(probe.env.PEYTON_CONNECTOR_FIXTURES);
  assert.equal(frames[0].accountBinding, undefined);
  assert.match(frames[1].accountBinding, /^[a-f0-9]{64}$/);
  assert.ok(frames.every(f => f.root === probe.env.PEYTON_TEST_ROOT && f.type === 'execute'));
  const report = {
    version: '1.0.0',
    build: '9',
    connectorCompatibility: frames.map(f => ({
      id: f.id,
      passed: true,
      hello: {
        type: 'hello',
        protocol: f.protocol,
        version: '1.0.0',
        build: '9',
        bundleId: 'local.peyton.mail',
        mode: 'fixture',
        ...(f.accountBinding ? { accountBinding: f.accountBinding } : {})
      }
    }))
  };
  assert.ok(probe.accepts(report));
  assert.equal(connectorProbe('/synthetic/workspace').accepts(report), false);
  for (const change of [
    rows => rows.pop(),
    rows => (rows[0].id = rows[1].id),
    rows => (rows[0].hello.accountBinding = frames[1].accountBinding),
    rows => (rows[1].hello.accountBinding = 'f'.repeat(64)),
    rows => (rows[0].hello.mode = 'live'),
    rows => (rows[0].hello.build = '8'),
    rows => (rows[1].passed = false)
  ]) {
    const bad = structuredClone(report);
    change(bad.connectorCompatibility);
    assert.equal(probe.accepts(bad), false);
  }
});

test('local recovery needs measurable forward movement and stops on cycles and coverage loss', () => {
  const failure = {
    kind: 'test',
    cause: 'test failure',
    total: 90,
    tests: ['a', 'b'],
    failures: 2,
    errors: 0,
    locations: ['suite.py:8'],
    step: 1
  };
  const less = { ...failure, tests: ['a'], failures: 1 };
  assert.ok(checkProgress([failure], less).advance);
  for (const next of [
    { ...less, total: 68 },
    { ...less, tests: ['new'] },
    { ...failure, tests: ['b', 'a'], locations: ['other.py:15'] },
    { ...less, step: 0 },
    { ...less, step: 2, completedTests: 87 },
    { ...failure, cause: 'compiler error' },
    { ...less, total: undefined },
    { ...less, tests: [] }
  ])
    assert.equal(checkProgress([failure], next).advance, false);
  assert.ok(checkProgress([failure], { ...less, step: 2, completedTests: 90 }).advance);
  assert.match(checkProgress([failure, less], failure).reason, /returned/);
  const compiler = checkFailure(
    { kind: 'build', exitCode: 1 },
    'a.swift:1:2: error: x\na.swift:2:5: error: y\na.swift:2:5: error: y'
  );
  assert.equal(compiler.compilerErrors, 2);
  assert.ok(checkProgress([compiler], { ...compiler, compilerErrors: 1 }).advance);
  assert.ok(checkProgress([{ ...compiler, step: 0 }], failure).advance);
  assert.equal(checkProgress([compiler], failure).advance, false);
  assert.ok(checkProgress([{ ...compiler, kind: 'test' }], failure).advance);
  assert.equal(checkProgress([compiler], { ...compiler, locations: ['a.swift:6'] }).advance, false);
});

test('older distinct compiler holds require a new selection and retain all ancestors', () => {
  const failed = { cause: 'test failure', tests: ['a'], kind: 'test', failures: 1, errors: 0, total: 90 };
  const compiler = {
    kind: 'test',
    cause: 'compiler error',
    locations: ['suite.swift:40'],
    tests: ['setUpClass'],
    total: 68
  };
  const hold = {
    reviewedFix: 'first',
    failedCheck: 'second',
    diagnosedFailure: failed,
    failure: compiler,
    files: ['tests/suite.swift']
  };
  assert.ok(recovery(hold).selectedOnly);
  assert.deepEqual(
    ancestors(hold).map(s => s.sha),
    ['first', 'second']
  );
  assert.equal(recovery({ ...hold, failureHistory: [failed] }).advance, false);
  assert.equal(recovery({ ...hold, files: [] }).advance, false);
  assert.equal(recovery({ ...hold, diagnosedFailure: compiler }).advance, false);
  const snapshot = {
    files: new Map([['suite.swift', { bytes: Buffer.from('let value = 1' + '\n'.repeat(39) + 'let value = 2') }]])
  };
  assert.deepEqual(
    checkLocations(snapshot, ['suite.swift'], compiler).map(l => l.line),
    [1, 40]
  );
});

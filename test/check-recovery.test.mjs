import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFailure, failureSummary } from '../lib/check-failure.mjs';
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

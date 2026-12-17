import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  successor,
  unitCount,
  validProbe,
  nativeCompletion,
  observationKey,
  contractKey
} from '../lib/native-checks.mjs';
import { countLiterals, auditNative } from '../lib/native-audit.mjs';
import { nextPairNumber } from '../lib/build-comparison.mjs';
import { recoveryResult } from '../public/recovery.js';
test('native control requires one compiled marker and an observed named test', () => {
  const edit = { from: '"original"', marker: 'successorFixtureMarker' };
  assert.equal(successor('return "original"', edit), 'return "successorFixtureMarker"');
  for (const code of ['original', '"original" "original"', '"original" successorFixtureMarker'])
    assert.throws(() => successor(code, edit));
  const log = 'test_cycle (tests.Example) ... ok\nRan 3 tests in 0s\nOK\n';
  assert.equal(unitCount(log, 'test_cycle'), 3);
  assert.throws(() => unitCount(log.replace(' ... ok', ' ... skipped'), 'test_cycle'));
  assert.throws(() => unitCount(log, 'test_other'));
  const denied = { op: 'read', status: 'errSecAuthFailed', osstatus: -25293 };
  assert(validProbe('read', 1, denied, true));
  assert(!validProbe('write', 1, denied, true));
  assert(!validProbe('read', 0, denied, true));
  assert(!validProbe('read', 1, { ...denied, osstatus: -25300 }, true));
  assert(!validProbe('read', 0, { op: 'read', status: 'errSecSuccess', osstatus: 0 }, true));
});
test('redacted counts include tokens in code and distinguish references from literals', async () => {
  const scan = (s, source = false, allow = []) => countLiterals(Buffer.from(s), source, allow);
  assert.equal(scan('password = model.password', true), 0);
  assert.equal(scan('password = model.password'), 1);
  assert.equal(scan('client_secret = "fake"', true), 1);
  const label = createHash('sha256').update('password\0Enter a value').digest('hex');
  assert.equal(scan('password: "Enter a value"', true, [label]), 0);
  assert.equal(scan('password: "Enter a value!"', true, [label]), 1);
  assert.equal(scan(['ya29.', '1//', 'GOCSPX-', 'Bearer '].map(p => p + 'x'.repeat(18)).join('\n'), true), 4);
  await assert.rejects(auditNative({}, { appName: '../outside' }, new AbortController().signal), /Invalid audit/);
});
test('only the delegated final phase with the pinned observation and all four proofs can advance', () => {
  const project = { id: 'p', testProfile: { enabled: true, autoVerify: true, completePhaseOnPass: false } };
  const ticket = {
    id: 't',
    projectId: 'p',
    revision: 2,
    status: 'ready',
    executionBlocker: { phaseId: 'v' },
    phases: [{ id: 'v', name: 'Automated verification', status: 'pending' }],
    notes: [{ id: 'note', comparisonId: 'pair', createdAt: '2026-01-02', text: 'One — worked\nTwo — worked' }]
  };
  const pair = {
    projectId: 'p',
    ticketId: 't',
    revision: 2,
    pairId: 'pair',
    at: '2026-01-01',
    builds: [
      { label: 'One', build: '1' },
      { label: 'Two', build: '2' }
    ],
    runId: 'r',
    fingerprint: 'tree'
  };
  const snapshot = { runId: 'r', source: 'source', targets: 'targets', build: '3' };
  const spec = {
    ...snapshot,
    finishVerification: true,
    unit: 'test_cycle',
    tree: 'tree',
    reported: observationKey(pair, ticket)
  };
  const transition = {
    changedCode: true,
    unit: spec.unit,
    builds: [
      { build: '4', tests: 2 },
      { build: '5', tests: 2 }
    ],
    probes: [{ code: 0 }, { code: 0 }, { code: -25293 }]
  };
  const audit = {
    counts: ['build', 'logs', 'preferences'].map(location => ({
      location,
      files: 1,
      candidates: 0,
      missing: 0,
      readErrors: 0,
      symlinksSkipped: 0
    }))
  };
  const attempts = [
    ['saved-verification', snapshot],
    ['saved-signature', { build: '3' }],
    ['native-keychain-continuity', transition],
    ['native-credential-audit', audit]
  ].map(([id, evidence]) => ({ id, evidence, status: 'passed' }));
  const finish = (s = spec, a = attempts) => nativeCompletion(project, ticket, s, pair, a);
  assert.match(finish(), /Owner reported success on Builds 1 and 2/);
  assert.match(String(recoveryResult({ attempts, phaseCompleted: true, summary: finish() })), /test_cycle/);
  assert.equal(nextPairNumber([], [{ id: 'recovery-evidence:1', projectId: 'p', receipt: { attempts } }], 'p', '3'), 6);
  for (const a of attempts)
    assert.equal(
      finish(
        spec,
        attempts.filter(x => x !== a)
      ),
      undefined
    );
  for (const patch of [{ finishVerification: false }, { reported: null }, { source: 'changed' }, { tree: 'changed' }])
    assert.equal(finish({ ...spec, ...patch }), undefined);
  audit.counts[0].readErrors = 1;
  assert.equal(finish(), undefined);
  audit.counts[0].readErrors = 0;
  transition.probes[2].code = 0;
  assert.equal(finish(), undefined);
  transition.probes[2].code = -25293;
  const pin = contractKey(project, ticket);
  assert.notEqual(pin, contractKey(project, { ...ticket, revision: 3 }));
  ticket.notes[0].text = 'One — worked\nTwo — failed';
  assert.equal(finish(), undefined);
  assert.equal(finish({ ...spec, reported: observationKey(pair, ticket) }), undefined);
});

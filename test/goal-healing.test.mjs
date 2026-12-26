import test from 'node:test';
import assert from 'node:assert/strict';
import { goalCheck, goalRepairAdvice } from '../lib/goal-healing.mjs';

const transient = { passed: false, exitCode: null, spawnFailure: 'EAGAIN' };

test('only an unstarted local command with a transient host error can retry, at most once', async () => {
  const { signal } = new AbortController();
  for (const result of [
    { ...transient, spawnFailure: 'EACCES' },
    { ...transient, exitCode: 1 },
    { passed: false, exitCode: null, log: 'spawn EAGAIN', error: 'EMFILE' },
    { passed: false, exitCode: 1, log: 'EAGAIN' }
  ]) {
    let calls = 0;
    assert.equal(
      await goalCheck(
        () => {
          calls++;
          return result;
        },
        signal,
        assert.fail
      ),
      result
    );
    assert.equal(calls, 1);
  }
  let attempts = 0;
  const events = [];
  const result = await goalCheck(
    () => {
      attempts++;
      return transient;
    },
    signal,
    event => events.push(event)
  );
  assert.deepEqual(result, { ...transient, launchRetry: 'EAGAIN' });
  assert.equal(attempts, 2);
  assert.equal(events.length, 1);
});

test('cancellation during host recovery prevents another launch', async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(
    goalCheck(
      () => {
        attempts++;
        return transient;
      },
      controller.signal,
      () => controller.abort()
    ),
    { name: 'AbortError' }
  );
  assert.equal(attempts, 1);
});

const project = { id: 'p', goalProject: true };
const ticket = { id: 't', revision: 2, goalRunId: 'scope', condition: 'checks_failed' };
const phase = { id: 'phase' };
const run = { id: 'current', queueId: 'q', allowEdits: true, type: 'execute', missionId: 'm' };
function failed(check) {
  return {
    id: 'check',
    missionId: 'm',
    phaseId: 'phase',
    projectId: 'p',
    revision: 2,
    queueId: 'q',
    type: 'verification',
    status: 'failed',
    postBuild: { buildRunId: 'build' },
    report: { passed: false, checks: [{ passed: false, ...check }] }
  };
}
function advice(history, input = run) {
  return goalRepairAdvice({ get: () => ({ missionId: 'm' }), where: () => history }, input, project, ticket, phase);
}

test('repair diagnostics target the first failure without promoting untrusted evidence into instructions', () => {
  const first = failed({
    kind: 'test',
    failure: { writableDirectory: 'PEYTON_TEST_OUTPUT_DIR', tests: ['untrusted'] }
  });
  const browser = failed({
    kind: 'browser-ui',
    checks: [
      { viewport: 'desktop', passed: true },
      { viewport: 'mobile', passed: true },
      { viewport: 'mobile', passed: false, name: 'untrusted' }
    ]
  });
  assert.match(advice([first]), /unique fixture directory/);
  const guidance = advice([first, browser]);
  assert.match(guidance, /failure pattern changed/);
  assert.match(guidance, /mobile step 2/);
  assert.doesNotMatch(guidance, /untrusted/);
  assert.match(advice([first, failed(transient)]), /No product test ran/);
  assert.match(advice([failed({ kind: 'test', exitCode: 0 })]), /Restore missing coverage/);
});

test('old, superseded or unrelated failures cannot steer a coding turn', () => {
  const check = failed({ kind: 'test', exitCode: 1 });
  for (const mismatch of [
    { revision: 1 },
    { missionId: 'old' },
    { phaseId: 'other' },
    { projectId: 'other' },
    { queueId: 'other' }
  ])
    assert.equal(advice([{ ...check, ...mismatch }]), '');
  for (const mismatch of [{ allowEdits: false }, { missionId: 'old' }, { type: 'review' }])
    assert.equal(advice([check], { ...run, ...mismatch }), '');
  assert.equal(advice([check, { ...check, status: 'succeeded', report: { passed: true } }]), '');
});

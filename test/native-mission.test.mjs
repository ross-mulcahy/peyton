import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runVerification, evidenceFingerprint, passingChecks } from '../lib/verification.mjs';
import { freshCandidate } from '../lib/native-candidate.mjs';
import { workflowState } from '../lib/ai-efficiency.mjs';
import { requestedFrames, workerEvidence, reusableImages } from '../lib/native-evidence.mjs';
import { containedFailure } from '../lib/failure-scope.mjs';
import { desktopCheck, desktopPlan } from '../lib/desktop-checks.mjs';
import { nativeRequest, desktopObstacle, evidenceGap } from '../lib/native-recovery.mjs';
import { png } from './fixture-png.mjs';

test('AU-21/22 new candidate uses unchanged worker targets once, with bounded verified attachments', async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'candidate-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  const project = {
    id: 'p',
    path,
    projectFolder: path + '-parent',
    folderAccess: { mode: 'read-write', path },
    isolation: 'ticket',
    autonomy: 'L4',
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['source'],
      targets: ['demo'],
      commands: [{ name: 'Build', kind: 'build', argv: ['build'] }],
      native: { executable: 'demo' }
    }
  };
  await writeFile(join(path, 'source'), 'source');
  await writeFile(join(path, 'demo'), 'build');
  const blocker = {
    owner: 'peyton',
    kind: 'capability_unavailable',
    runId: 'worker',
    reason: 'Need preview.png from build 57',
    phaseId: 'phase',
    revision: 2
  };
  const ticket = {
    id: 't',
    projectId: project.id,
    revision: 2,
    executionBlocker: blocker,
    workCopy: { status: 'active', folder: project.projectFolder, path },
    phases: [{ id: 'phase', name: 'Build' }],
    questions: []
  };
  const worker = {
    id: 'worker',
    queueId: 'job',
    projectId: project.id,
    ticketId: ticket.id,
    revision: 2,
    phaseId: 'phase',
    type: 'execute',
    status: 'succeeded',
    allowEdits: true,
    result: { outcome: 'blocked' },
    context: { project, ticket },
    testIntegrity: { passed: true },
    claimCheck: { passed: true },
    activityLedger: { files: ['source'] }
  };
  blocker.fingerprint = workflowState(ticket, project, await evidenceFingerprint(project));
  const fingerprint = await evidenceFingerprint(project);
  const local = { ...project, permissions: [], localWorkers: true };
  const host = { ...project, permissions: [{ id: 'host' }] };
  const scopedTicket = {
    ...ticket,
    executionBlocker: { ...blocker, fingerprint: workflowState(ticket, local, fingerprint) }
  };
  const matches = (scope, current = host, evidence = fingerprint) =>
    freshCandidate({
      project: current,
      ticket: scopedTicket,
      queueId: 'job',
      fingerprint: evidence,
      worker: { ...worker, context: { project: scope, ticket } }
    });
  assert.equal(matches(local), true);
  assert.equal(matches({ ...local, localWorkers: false }), false);
  assert.equal(matches({ ...local, permissions: host.permissions }), false);
  assert.equal(matches(local, host, 'changed'), false);
  assert.equal(matches(local, { ...host, context: 'changed' }), false);
  const run = { ...worker, id: randomUUID(), type: 'verification', capabilityRecovery: { previousBlocker: blocker } };
  let calls = 0;
  const verify = (queueId, previousCheck = null, build = '57') =>
    runVerification({
      project,
      outputDirectory: join(path, 'runs', run.id),
      signal: new AbortController().signal,
      onEvent: () => {},
      requiredEvidence: blocker,
      candidate: { ticket, worker, queueId },
      previousCheck,
      commandImpl: async (_argv, { output, native }) => {
        calls++;
        assert.equal(native, true);
        await writeFile(join(output, 'preview.png'), png());
        await writeFile(
          join(output, 'report.json'),
          JSON.stringify({
            format: 'peyton-native-smoke',
            passed: true,
            build,
            checks: [{ name: 'opens', passed: true }],
            attachments: [{ file: 'preview.png' }]
          })
        );
        return { passed: true, exitCode: 0, log: '', error: '' };
      }
    });
  assert.equal((await verify('another')).report.passed, false);
  assert.equal(calls, 0);
  assert.equal((await verify('job', null, '58')).report.checks.at(-1).kind, 'required-evidence');
  Object.assign(run, await verify('job'));
  assert.ok(run.report.passed, JSON.stringify(run.report.checks));
  assert.equal(run.report.checks[0].kind, 'worker-build');
  const checks = await passingChecks(project, ticket, [run]);
  const evidence = async (owner = [], images = true) =>
    workerEvidence({ dataDir: path, checks, history: [run], project, ticket, owner, images });
  const handoff = await evidence();
  assert.equal(handoff.checks.attachments[0].filename, 'native-preview.png');
  assert.equal(handoff.screenshots[0].verificationRunId, run.id);
  assert.deepEqual(handoff.files, [png()]);
  assert.equal((await evidence([{}, {}, {}])).files.length, 0);
  assert.equal((await evidence([], false)).files.length, 0);
  assert.equal((await reusableImages(path, run, blocker)).length, 1);
  await writeFile(join(path, 'runs', run.id, 'artifacts', handoff.screenshots[0].id + '.bin'), 'tampered');
  assert.equal((await reusableImages(path, run, blocker)).length, 0);
  assert.equal((await evidence()).files.length, 0);
  await writeFile(join(path, 'demo'), 'drift');
  assert.equal(await passingChecks(project, ticket, [run]), null);
  assert.equal((await verify('job')).report.passed, false);
  blocker.fingerprint = workflowState(ticket, project, await evidenceFingerprint(project));
  assert.equal((await verify('job', run)).report.passed, false);
  assert.equal(calls, 2);
  await writeFile(join(path, 'demo'), 'build');
  await writeFile(join(path, 'source'), 'updated');
  blocker.reason = 'The saved native report covers build 57.';
  blocker.nextAction = 'Run the native smoke on the updated source.';
  assert.equal(nativeRequest(blocker).referenceBuild, '57');
  blocker.fingerprint = workflowState(ticket, project, await evidenceFingerprint(project));
  assert.equal((await verify('another', null, '58')).report.passed, false);
  assert.equal((await verify('job', null, '57')).report.passed, false);
  assert.equal((await verify('job', null, '58')).report.passed, true);
  for (const suffix of [' Verify build 57.', ' Preserve the exact build.', ' Use 57.']) {
    assert.deepEqual(nativeRequest({ ...blocker, nextAction: blocker.nextAction + suffix }).builds, ['57']);
  }
  assert.deepEqual(nativeRequest({ ...blocker, reason: 'Verify build 57.' }).builds, ['57']);
  blocker.reason = 'The previous verification covers build 57, which predates the source changes.';
  blocker.nextAction = 'Build and test the updated source.';
  assert.equal(nativeRequest(blocker).historical, '57');
  for (const nextAction of ['Verify build 57', 'Build and test the updated source. Preserve build 57.', 'Run tests.']) {
    assert.deepEqual(nativeRequest({ ...blocker, nextAction }).builds, ['57']);
  }
  blocker.fingerprint = workflowState(ticket, project, await evidenceFingerprint(project));
  const rebuild = previousCheck =>
    runVerification({
      project,
      outputDirectory: join(path, 'rebuild'),
      signal: new AbortController().signal,
      onEvent: () => {},
      requiredEvidence: blocker,
      candidate: { ticket, worker, queueId: 'job' },
      previousCheck,
      commandImpl: async (_argv, { output, native }) => {
        if (!native) await writeFile(join(path, 'demo'), 'new build');
        else
          await writeFile(
            join(output, 'report.json'),
            JSON.stringify({
              format: 'peyton-native-smoke',
              passed: true,
              build: '58',
              checks: [{ name: 'opens', passed: true }]
            })
          );
        return { passed: true, exitCode: 0, log: '', error: '' };
      }
    });
  assert.equal((await rebuild(null)).report.passed, false);
  const updated = await rebuild(run);
  assert.ok(updated.report.passed, JSON.stringify(updated.report.checks));
  assert.equal(updated.report.checks[0].kind, 'changed-source');
  assert.match(evidenceGap(blocker, run), /distinct/);
});
test('AU-23 contains only an isolated current native evidence failure', () => {
  const project = { id: 'p', path: '/folder', isolation: 'ticket', autonomy: 'L4' };
  const ticket = {
    id: 't',
    revision: 2,
    workCopy: { path: '/copy', status: 'active', folder: project.path },
    executionBlocker: { runId: 'worker', phaseId: 'phase', revision: 2 }
  };
  const run = {
    type: 'verification',
    ticketId: 't',
    projectId: 'p',
    revision: 2,
    status: 'failed',
    failureKind: 'native_evidence',
    phaseId: 'phase',
    recoveryOf: 'worker',
    report: { passed: false, checks: [{ passed: false, kind: 'candidate-mismatch' }] },
    context: { project: { projectFolder: project.path, path: '/copy' }, ticket }
  };
  assert.ok(containedFailure(run, ticket, project));
  for (const patch of [{ appConnector: {} }, { revision: 1 }, { recoveryOf: 'old' }, { status: 'cancelled' }])
    assert.ok(!containedFailure({ ...run, ...patch }, ticket, project));
  assert.ok(!containedFailure(run, ticket, { ...project, isolation: 'shared' }));
  run.report.checks.push({ kind: 'setup', passed: false, error: 'Permission denied' });
  assert.ok(!containedFailure(run, ticket, project));
});
test('AU-23 offline desktop evidence requires ordered events, observed state, matching build and retained frames', async () => {
  const plan = desktopPlan(
    ['menu', 'shortcut', 'click', 'double-click'].map(action => ({ action, target: 'demo', expect: 'opened' }))
  );
  assert.throws(() => desktopPlan([{ action: 'shell', target: 'a', expect: 'b' }]));
  const steps = plan.map(({ action, target, expect }, i) => ({
    action,
    target,
    observed: expect,
    dispatched: true,
    file: 'desktop-' + (i + 1) + '.png'
  }));
  const trace = { format: 'peyton-desktop-v1', build: '17', offline: true, steps };
  const check = (patch = {}, read = () => png(), save = () => true) =>
    desktopCheck(plan, { build: '17', desktop: { ...trace, ...patch } }, read, save);
  assert.ok((await check()).passed);
  for (const patch of [
    { build: '13' },
    { offline: false },
    { steps: steps.slice().reverse() },
    { steps: steps.map(s => ({ ...s, dispatched: false })) }
  ])
    assert.ok(!(await check(patch)).passed);
  assert.ok(!(await check({}, () => Buffer.from('bad'))).passed);
  assert.ok(
    !(
      await check(
        {},
        () => png(),
        () => false
      )
    ).passed
  );
  const ask = { reason: 'Record Control-click in builds 17 and 18' };
  assert.match(desktopObstacle(nativeRequest(ask), { native: { desktop: plan } }), /comparison/);
  assert.match(evidenceGap(ask, { report: { checks: [] } }), /comparison/);
  assert.match(desktopObstacle(nativeRequest({ reason: 'Try a context menu' }), {}), /offline/);
  assert.equal(desktopObstacle(nativeRequest({ reason: 'Record the test results' }), {}), '');
});

test('AU-21 view descriptions can identify frames for context without broadening exact evidence requests', () => {
  const frames = [
    'native-date.png',
    'native-catalog-preview.png',
    'native-text-fallback.png',
    'native-other-preview.png'
  ].map(filename => ({ artifact: { filename } }));
  const pick = nextAction => requestedFrames(frames, { nextAction }).map(f => f.artifact.filename);
  assert.deepEqual(pick('Compare the catalog and text fallback side by side.'), [
    'native-text-fallback.png',
    'native-catalog-preview.png'
  ]);
  assert.deepEqual(pick('Show the catalog and date.png.'), ['native-date.png']);
  assert.deepEqual(pick('Show the native preview screenshot.'), []);
  assert.deepEqual(pick('Show the catalog using missing.png.'), []);
  assert.deepEqual(requestedFrames(frames, null), []);
});

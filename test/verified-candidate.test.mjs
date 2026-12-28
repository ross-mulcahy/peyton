import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createWorkspace, workspacePaths, workspaceChanges } from '../lib/ticket-workspace.mjs';
import { collectSource } from '../lib/source-repository.mjs';
import { candidateMembers, retainCandidate } from '../lib/verified-candidate.mjs';
import { checkGroup, candidateBundle } from '../lib/integration-group.mjs';
import { createOutcomeChecks } from '../lib/outcome-autopilot.mjs';
import { outcomeScope } from '../lib/mission-budget.mjs';
import { evidencePanel } from '../public/evidence-panel.js';

async function setup(t, withTest = false) {
  const { dir } = await temporaryWorkspace(t, 'peyton-candidate-');
  const path = join(dir, 'project'),
    dataDir = join(dir, 'data');
  await mkdir(path);
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(path, 'lib.py'), 'base');
  if (withTest) await writeFile(join(path, 'test_contract.swift'), 'check(true)');
  const project = {
    id: 'p',
    workspace: 'personal',
    autonomy: 'L4',
    integration: true,
    isolation: 'ticket',
    path,
    updatedAt: 'now',
    testProfile: {
      version: 1,
      enabled: true,
      sources: withTest ? ['lib.py', 'test_contract.swift'] : ['lib.py'],
      targets: ['lib.py'],
      commands: [{ kind: 'test', name: 'Tests', argv: ['test'] }]
    }
  };
  const tickets = [],
    runs = [],
    settings = new Map(),
    seen = [];
  for (const id of ['parent', 'child']) {
    const copy = await createWorkspace({
      dataDir,
      folder: path,
      source: tickets[0]?.workCopy.path ?? path,
      projectId: 'p',
      ticketId: id
    });
    await writeFile(join(copy.path, 'lib.py'), id === 'parent' ? 'parent' : 'parent + child');
    const verified = { revision: 1, buildRunId: id + '-edit', checksRunId: id + '-test', reviewRunId: id + '-review' };
    const common = { revision: 1, ticketId: id, projectId: 'p', status: 'succeeded' };
    runs.push(
      {
        ...common,
        id: verified.buildRunId,
        type: 'execute',
        claimCheck: { passed: true },
        activityLedger: { files: ['lib.py'] }
      },
      {
        ...common,
        id: verified.checksRunId,
        type: 'verification',
        postBuild: { buildRunId: verified.buildRunId },
        report: { passed: true, checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 1 } }] }
      },
      {
        ...common,
        id: verified.reviewRunId,
        type: 'review',
        reviewOf: { buildRunIds: [verified.buildRunId] },
        review: { verdict: 'approve', criteria: [{ id: 'AC1', status: 'met', evidence: 'app.js:1' }] }
      }
    );
    tickets.push({
      id,
      revision: 1,
      updatedAt: 'now',
      workspace: 'personal',
      projectId: 'p',
      title: id,
      status: 'review',
      verified,
      phases: [{ status: 'completed' }],
      questions: [],
      dependencies: tickets.map(t => t.id),
      workCopy: { ...copy, status: 'active', folder: path }
    });
  }
  const store = {
    all: key => (key === 'tickets' ? tickets : key === 'runs' ? runs : [...settings.values()]),
    where: (table, k, v) => store.all(table).filter(t => t[k] === v),
    get: (table, id) =>
      table === 'projects'
        ? project
        : table === 'local_settings'
          ? settings.get(id)
          : store.all(table).find(t => t.id === id),
    put: (_, row) => {
      settings.set(row.id, row);
      return row;
    }
  };
  const app = {
    store,
    dataDir,
    projectPath: async x => x,
    queue: { preferences: () => ({}), current: () => null },
    hasActive: () => false,
    maintain: async fn => fn(),
    verificationOptions: {
      buildStore: store,
      commandImpl: async (_, { root }) => {
        seen.push(await readFile(join(root, 'lib.py'), 'utf8'));
        return { passed: true, exitCode: 0, log: '1 passed', error: '' };
      }
    },
    sourceControl: {
      assertReviewed: async () => {},
      candidate: (_, root) => collectSource(root, null),
      integration: async () => {
        seen.push('promoted');
      }
    }
  };
  return { app, project, tickets, runs, seen };
}
test('a scoped dependent checks the reviewed chain once without dispatch, promotion or acceptance', async t => {
  const { app, project, tickets, seen } = await setup(t);
  const state = {
    status: 'running',
    projectId: 'p',
    level: 'L4',
    scope: outcomeScope(project),
    ticketIds: ['child'],
    scoped: true,
    checks: [],
    startedAt: new Date().toISOString(),
    limits: { maxMinutes: 5 },
    runId: 'test'
  };
  const done = Promise.withResolvers();
  const outcome = createOutcomeChecks(
    app,
    () => state,
    (_, patch) => Object.assign(state, patch),
    done.resolve,
    Date.now
  );
  assert.equal(outcome.advance(state, project, tickets, []), true);
  await done.promise;
  const check = state.checks[0];
  assert.equal(check.status, 'passed', check.message);
  assert.deepEqual(check.ticketIds, ['parent', 'child']);
  assert.equal(check.candidate, true);
  assert.equal(outcome.advance(state, project, tickets, []), false);
  assert.deepEqual(state.ticketIds, ['child']);
  assert.deepEqual(seen, ['parent + child']);
  assert.equal(await readFile(join(project.path, 'lib.py'), 'utf8'), 'base');
  assert.ok(tickets.every(t => t.status === 'review'));
});
test('candidate excludes changed evidence, cycles, owner holds and unrelated copies', async t => {
  const { app, project, tickets, runs } = await setup(t);
  const select = () => candidateMembers(app, project, tickets[1], tickets).map(t => t.id);
  tickets.push({ ...tickets[0], id: 'other' });
  assert.deepEqual(select(), ['parent', 'child']);
  const original = tickets[0];
  for (const patch of [
    { verified: null },
    { dependencies: ['child'] },
    { questions: [{ answer: '' }] },
    { revision: 2 },
    { condition: 'pending' },
    { deletedAt: 'now' },
    { workspace: 'other' }
  ]) {
    tickets[0] = { ...original, ...patch };
    assert.deepEqual(select(), []);
  }
  tickets[0] = original;
  runs[2].review.verdict = 'changes_requested';
  assert.deepEqual(select(), []);
});
test('changed starting files and stale Git receipts stop a candidate before testing', async t => {
  const { app, project, tickets, seen } = await setup(t);
  const run = () => checkGroup(app, project, tickets, undefined, undefined, true);
  await writeFile(join(tickets[0].workCopy.path, 'lib.py'), 'different');
  assert.match((await run()).message, /starting files/);
  app.sourceControl.assertReviewed = async () => {
    throw Object.assign(Error('Changed branch'), { status: 409 });
  };
  assert.match((await run()).message, /Changed branch/);
  assert.deepEqual(seen, []);
});
test('the saved app is bound to the reviewed inputs and checked before Finder reveal', async t => {
  const { app, project, tickets } = await setup(t);
  const receipt = await checkGroup(app, project, tickets, undefined, undefined, true);
  assert.ok(receipt.passed, receipt.message);
  const appDir = join(project.path, 'build', 'Shop.app');
  await mkdir(appDir, { recursive: true });
  await writeFile(join(appDir, 'file'), 'test');
  const profile = { testProfile: { native: { executable: 'build/Shop.app/Contents/MacOS/Shop' } } };
  receipt.bundle = await retainCandidate(app.dataDir, project.path, profile, {
    checks: [{ kind: 'native-smoke', passed: true, nativeBuild: '5' }]
  });
  const get = () => candidateBundle(app, 'p', receipt.bundle.key);
  const result = await get();
  assert.match(
    String(evidencePanel({ tickets, groups: [receipt] }, project, x => x)),
    /data-action="reveal-candidate".*Show Build 5 in Finder/
  );
  await writeFile(join(result, 'file'), 'tampered');
  await assert.rejects(get, /bundle changed/);
  await writeFile(join(result, 'file'), 'test');
  tickets[0].updatedAt = 'later';
  await assert.rejects(get, /inputs changed/);
});
import { verificationStamp, dispatchBlockers, verifiedForDependents } from '../lib/autonomy.mjs';
import { createSourceControl } from '../lib/source-control.mjs';
import { repository } from '../lib/source-repository.mjs';
import { createAutopilot } from '../lib/autopilot.mjs';
import { planSignature } from '../lib/queue.mjs';
import { ticketBudgetReason } from '../lib/mission-budget.mjs';
import { missionReadiness } from '../lib/mission-readiness.mjs';
import { validateCopy } from '../lib/working-reconciliation.mjs';

import { connectorPermission, connectorPolicy, appConnectorCheck } from '../lib/app-connector.mjs';
import { verifyCopyRoute } from '../lib/working-reconciliation.mjs';
import { signingPlan } from '../lib/signed-candidate.mjs';
async function reconcileFixture(t, conflict = false, native = null, withTest = false, verification = false) {
  const target = native ? '11111111-1111-4111-8111-111111111111' : 'target';
  const { app, project: p, tickets, runs, seen } = await setup(t, withTest);
  const { store, queue } = app;
  p.folderAccess = { mode: 'read-write', path: p.path };
  p.name = 'Reader';
  if (native) native(app, p, target);
  if (verification) p.testProfile.autoVerify = true;
  app.sourceControl = createSourceControl(app);
  for (const ticket of tickets) {
    const run = store.get('runs', ticket.verified.buildRunId);
    run.sourceCheckpoint = await app.sourceControl.checkpoint(p, ticket, 'After edit', run.id);
    assert.ok(run.sourceCheckpoint?.sha);
  }
  const group = await checkGroup(app, p, tickets, AbortSignal.timeout(30000), null, true);
  assert.equal(group.passed, true, group.message);
  seen.length = 0;
  const copy = await createWorkspace({ dataDir: app.dataDir, folder: p.path, projectId: p.id, ticketId: target });
  await writeFile(join(copy.path, conflict ? 'lib.py' : 'feature.py'), 'new feature');
  await writeFile(join(copy.path, 'private.bin'), 'untracked');
  const ticket = {
    id: target,
    ...(native
      ? {
          appConnector: { status: 'passed', revision: 1, grantId: 'g' },
          reconciled: { checkId: 'prior', phaseId: 'one', revision: 1, grantId: 'g' }
        }
      : {}),
    workspace: p.workspace,
    projectId: p.id,
    revision: 1,
    updatedAt: 'now',
    title: 'Feature',
    status: 'ready',
    condition: 'cancelled',
    questions: [],
    dependencies: [],
    provider: 'codex',
    phases: [{ id: 'one', name: 'Build', status: 'pending' }],
    workCopy: { ...copy, createdAt: '2020', status: 'active', folder: p.path }
  };
  if (verification) {
    ticket.phases.push({ id: 'two', name: 'Automated verification', status: 'pending' });
  }
  tickets.push(ticket);
  const checkpoint = await app.sourceControl.checkpoint(p, ticket, 'After edit', 'earlier');
  const { manifest } = workspacePaths(app.dataDir, p.id, ticket.id, p.path);
  await writeFile(
    manifest,
    JSON.stringify({ ...JSON.parse(await readFile(manifest, 'utf8')), createdAt: ticket.workCopy.createdAt })
  );
  const job = {
    id: 'job',
    projectId: p.id,
    ticketId: ticket.id,
    mode: 'continue',
    status: 'paused',
    budgetHeld: true,
    waitingOn: 'external',
    activeRunId: 'worker',
    accessMode: 'inherit',
    updatedAt: 'now',
    signature: planSignature(ticket, p)
  };
  const worker = {
    id: 'worker',
    ticketId: ticket.id,
    phaseId: 'one',
    queueId: 'job',
    projectId: p.id,
    revision: 1,
    allowEdits: true,
    type: 'execute',
    provider: 'codex',
    status: 'cancelled',
    error: ticketBudgetReason,
    tokenAllowance: 150000,
    activityLedger: { files: [] },
    sourceCheckpoint: { ...checkpoint, changed: false },
    context: { project: { path: copy.path, localWorkers: true } }
  };
  runs.push(worker);
  const done = Promise.withResolvers();
  const { all, put } = store;
  store.all = k => (k === 'projects' ? [p] : all(k));
  store.atomic = f => f();
  store.runEvents = (id, { limit }) => store.get('runs', id).events.slice(-limit);
  store.appendRunEvent = (id, e) => store.get('runs', id).events.push(e);
  store.put = (table, row) => {
    if (table === 'tickets') return Object.assign(ticket, row);
    if (table === 'queue') return Object.assign(job, row);
    if (table === 'runs') {
      const existing = runs.find(r => r.id === row.id);
      if (existing) return Object.assign(existing, row);
      runs.push(row);
      return row;
    }
    return put(table, row);
  };
  queue.list = () => [job];
  queue.kick = () => done.resolve();
  queue.current = k => (k === ticket.id && job.status !== 'completed' ? job : null);
  app.active = new Map();
  app.allowedProviders = () => ['codex'];
  app.autopilot = createAutopilot({ app, store, queue, notify: () => {} });
  t.after(() => app.autopilot.close());
  const ready = () => missionReadiness(app, p);
  const row = () => ready().rows.find(r => r.ticketId === ticket.id);
  const start = (reviewCopy = false) =>
    app.autopilot.start(p.id, {
      plan: ready().plan,
      selection: [{ ticketId: ticket.id, queueVersion: job.updatedAt }],
      localWorkers: true,
      offlineRecovery: true,
      subscriptionOnly: true,
      maxMinutes: 5,
      maxTokens: 200000,
      ticketTokens: 200000,
      reviewCopy
    });
  const finish = async () => {
    await done.promise;
    return app.autopilot.status(p.id);
  };
  return { app, p, seen, start, finish, ticket, job, worker, row, group };
}
test('L4 merges only managed files, replays a verified chain and budgets one tool-free review', async t => {
  const { app, p, seen, start, finish, ticket, job, row } = await reconcileFixture(t);
  const calls = [];
  app.providers = {
    get: () => ({
      run: async req => {
        calls.push(req);
        req.onEvent({ type: 'usage', usage: { input_tokens: 1234, output_tokens: 55 } });
        return {
          verdict: 'approve',
          summary: 'Needs a live check',
          criteria: [{ id: 'AC1', status: 'unclear', evidence: 'Live check missing' }],
          findings: []
        };
      }
    })
  };
  assert.ok(row().reconciliation);
  const state = start(true);
  assert.equal(state.buildInbox, null);
  const result = await finish();
  assert.equal(result.status, 'finished', result.stopReason);
  assert.equal(result.report.tokens, 1289);
  assert.equal(result.checks[0].status, 'held');
  assert.equal(result.checks[0].verificationRoute.kind, 'verification');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].run.allowEdits, false);
  assert.equal(calls[0].run.benchmarkTextOnly, true);
  assert.match(calls[0].prompt, /new feature/);
  assert.doesNotMatch(calls[0].prompt, /private.bin/);
  assert.deepEqual(seen, ['parent + child']);
  assert.equal(job.status, 'paused');
  assert.match(job.reason, /Evidence still needed/);
  assert.equal(ticket.verified, undefined);
  const earlier = { ticketId: ticket.id, revision: 1, status: 'succeeded' };
  assert.equal(
    verificationStamp(ticket, [
      { ...earlier, type: 'execute', activityLedger: { files: ['file'] } },
      { ...earlier, type: 'verification', report: { passed: true } },
      app.store.all('runs').at(-1)
    ]),
    null
  );
  assert.equal(row().status, 'held');
  assert.equal(await readFile(join(ticket.workCopy.path, 'lib.py'), 'utf8'), 'base');
  const receipt = app.store.get('local_settings', 'working-copy:target');
  await validateCopy(app, receipt);
  const appDir = join(p.path, 'build', 'Shop.app');
  await mkdir(appDir, { recursive: true });
  await writeFile(join(appDir, 'file'), 'test');
  const profile = { testProfile: { native: { executable: 'build/Shop.app/Contents/MacOS/Shop' } } };
  receipt.bundle = await retainCandidate(app.dataDir, p.path, profile, {
    checks: [{ kind: 'native-smoke', passed: true, nativeBuild: '6' }]
  });
  const retained = await candidateBundle(app, p.id, receipt.bundle.key);
  assert.equal(await readFile(join(retained, 'file'), 'utf8'), 'test');
  await writeFile(join(retained, 'file'), 'tampered');
  await assert.rejects(candidateBundle(app, p.id, receipt.bundle.key), /bundle changed/);
  const repo = await repository(app.dataDir, p.id);
  assert.equal(await repo.git('show', receipt.checkpoint.sha + ':lib.py'), 'parent + child');
  assert.equal(await repo.git('show', receipt.checkpoint.sha + ':feature.py'), 'new feature');
  assert.equal(await repo.git('show', 'main:lib.py'), 'base');
  await writeFile(join(ticket.workCopy.path, 'feature.py'), 'changed');
  await assert.rejects(validateCopy(app, receipt), /changed/);
});
test('reconciliation preserves owner holds and stops on conflicting edits before a model or test call', async t => {
  const { app, seen, start, finish, job, row, worker, ticket } = await reconcileFixture(t, true);
  for (const [obj, key, value] of [
    [job, 'manualPause', true],
    [job, 'budgetHeld', false],
    [worker.activityLedger, 'files', ['edit']],
    [ticket, 'liveConfirmation', {}],
    [worker.sourceCheckpoint, 'changed', true]
  ]) {
    const old = obj[key];
    obj[key] = value;
    assert.equal(row().reconciliation, undefined);
    obj[key] = old;
  }
  assert.ok(row().reconciliation);
  start();
  const result = await finish();
  assert.equal(result.status, 'stopped');
  assert.match(result.stopReason, /overlap/);
  assert.deepEqual(seen, []);
  assert.equal(app.store.get('local_settings', 'working-copy:target'), undefined);
});
test('a stale Git tip never supplies an automatic merge', async t => {
  const { app, p, seen, start, finish } = await reconcileFixture(t);
  const repo = await repository(app.dataDir, p.id);
  await repo.git('update-ref', 'refs/heads/peyton/PT-target', 'main');
  start();
  const result = await finish();
  assert.equal(result.status, 'stopped');
  assert.match(result.stopReason, /changed/);
  assert.deepEqual(seen, []);
});
test('stopping a reconciliation interrupts review without dispatching a retry or promoting the copy', async t => {
  const { app, p, start, finish, job } = await reconcileFixture(t);
  app.providers = {
    get: () => ({
      run: async ({ signal }) => {
        app.autopilot.stop(p.id);
        signal.throwIfAborted();
      }
    })
  };
  start(true);
  const result = await finish();
  assert.equal(result.ownerStopped, true, result.stopReason);
  assert.equal(job.status, 'paused');
  assert.equal(app.store.all('runs').at(-1).status, 'cancelled');
  assert.equal(app.store.get('local_settings', 'working-copy:target').passed, true);
});
test('a saved evidence-only review gets a single offline check with no second model call', async t => {
  const { app, p, seen, start, finish, ticket, row } = await reconcileFixture(t);
  start();
  assert.equal((await finish()).status, 'finished');
  const copy = app.store.get('local_settings', 'working-copy:target');
  const old = {
    id: 'prior-review',
    ticketId: ticket.id,
    projectId: p.id,
    phaseId: copy.plan.phaseId,
    revision: ticket.revision,
    type: 'review',
    status: 'succeeded',
    reviewOf: { workingCopy: copy.checkpoint.sha, base: copy.pinned.reviewed },
    review: {
      verdict: 'changes_requested',
      criteria: [{ id: 'AC1', status: 'unclear' }],
      findings: [
        { severity: 'blocker', breaks: 'AC1', issue: 'No live result on this build.', fix: 'Run a live check.' }
      ]
    }
  };
  app.store.put('runs', old);
  app.store.put('local_settings', { ...copy, reviewRunId: old.id });
  assert.ok(row().verificationOnly);
  assert.throws(() => start(true), /Select one reconciliation/);
  const done = Promise.withResolvers();
  app.queue.kick = () => done.resolve();
  start();
  await done.promise;
  const result = app.autopilot.status(p.id);
  assert.equal(result.status, 'finished', result.stopReason);
  assert.equal(result.report.tokens, 0);
  assert.equal(result.checks[0].status, 'held');
  assert.equal(row().status, 'held');
  assert.deepEqual(seen, ['parent + child']);
  assert.equal(app.store.all('runs').at(-1).id, old.id);
  assert.equal(app.store.get('local_settings', copy.id).verification.reviewRunId, old.id);
});

import { boundaryChecks } from '../lib/connector-boundary.mjs';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { createProjectsRoutes } from '../lib/server/routes/projects.mjs';
import { createAppCheckRoutes } from '../lib/server/routes/app-checks.mjs';
import { appConnectorMarkup } from '../public/app-connector.js';

async function signedMission(t, fault = '', proof = false, withTest = false, verification = false) {
  const calls = [];
  let number = 0;
  const { app, p, start, finish, ticket, row } = await reconcileFixture(
    t,
    false,
    (app, p, id) => {
      const bundle = 'build/Peyton Mail.app',
        executable = bundle + '/Contents/MacOS/PeytonMail';
      const identitySha1 = 'A'.repeat(40),
        identityName = 'Apple Development: Test Owner (TEAM123456)';
      p.signing = {
        status: 'approved',
        approvedBy: 'owner',
        projectPath: p.path,
        identitySha1,
        identityName,
        bundle,
        entitlements: '',
        entitlementsSha256: ''
      };
      p.permissions = [
        {
          id: 'g',
          projectId: p.id,
          projectPath: p.path,
          status: 'approved',
          approvedBy: 'owner',
          ...connectorPermission,
          appConnector: connectorPolicy(p, id)
        }
      ];
      app.store.put('local_settings', { id: 'app-check:g', operationId: 'prior' });
      p.testProfile.native = { executable };
      p.testProfile.targets = [executable];
      p.testProfile.commands.unshift({ kind: 'build', name: 'Build', argv: ['build'] });
      app.verificationOptions.signingExec = async (file, args) => {
        if (file === '/usr/bin/security')
          return { code: 0, output: '  1) ' + identitySha1 + ' "' + identityName + '"\n     1 valid identities found' };
        calls.push(args[0]);
        if (args[0] === '--force') {
          assert.equal(args[2], identitySha1);
          await writeFile(join(args.at(-1), 'Contents/signed'), 'signed');
        }
        return {
          code: fault === 'identity' && args.includes('-R') ? 1 : 0,
          output: 'CDHash=abc123\nAuthority=' + identityName + '\n'
        };
      };
      app.verificationOptions.commandImpl = async ([cmd, flag], { root, output, native, connectorEnv }) => {
        if (cmd === 'build') {
          number++;
          await mkdir(join(root, bundle, 'Contents/MacOS'), { recursive: true });
          await writeFile(join(root, executable), 'demo');
          await writeFile(
            join(root, bundle, 'Contents/Info.plist'),
            '<plist><dict><key>CFBundleVersion</key><string>' +
              number +
              '</string><key>CFBundleShortVersionString</key><string>1.0.0</string><key>CFBundleIdentifier</key><string>local.peyton.mail</string><key>PeytonAppConnectorVersion</key><string>1</string></dict></plist>'
          );
        }
        if (native) {
          assert.equal(flag, '--smoke-test');
          if (number === 3) {
            assert.equal(await readFile(join(cmd, '../../signed'), 'utf8'), 'signed');
            if (fault === 'tamper') await writeFile(cmd, 'changed');
          }
          if (fault !== 'stale' || number !== 3)
            await writeFile(
              join(output, 'report.json'),
              JSON.stringify({
                format: 'peyton-native-smoke',
                passed: true,
                build: String(number),
                version: '1.0.0',
                ...(connectorEnv ? { connectorCompatibility: fixtureReplies(connectorEnv, String(number)) } : {}),
                checks: [
                  { name: fault === 'fixture' ? 'opens' : appConnectorCheck, passed: true },
                  ...(proof === true || (typeof proof === 'function' && proof(number))
                    ? Object.values(boundaryChecks).map(name => ({ name, passed: true }))
                    : [])
                ]
              })
            );
        }
        if (number === 3 && cmd === 'test') {
          if (fault === 'stale')
            await writeFile(
              join(output, 'report.json'),
              JSON.stringify({
                format: 'peyton-native-smoke',
                passed: true,
                build: String(number),
                checks: [{ name: appConnectorCheck, passed: true }]
              })
            );
          if (fault === 'source') await writeFile(join(root, 'feature.py'), 'changed');
          if (fault === 'stop') app.active.values().next().value.abort();
        }
        return {
          passed: true,
          exitCode: 0,
          log: number === 3 && fault === 'coverage' ? '1 passed' : '4 passed',
          error: ''
        };
      };
    },
    withTest,
    verification
  );
  start();
  const initial = await finish();
  assert.equal(initial.status, 'finished', initial.stopReason);
  const get = () => app.store.get('local_settings', 'working-copy:' + ticket.id);
  const copy = get();
  assert.equal(copy.bundle.build, '2');
  const old = {
    id: 'review',
    ticketId: ticket.id,
    projectId: p.id,
    phaseId: copy.plan.phaseId,
    revision: 1,
    type: 'review',
    status: 'succeeded',
    reviewOf: { workingCopy: copy.checkpoint.sha, base: copy.pinned.reviewed },
    review: {
      verdict: 'changes_requested',
      criteria: [{ id: 'AC1', status: 'unclear' }],
      findings: [
        { severity: 'blocker', breaks: 'AC1', issue: 'No live result on this build.', fix: 'Run a live check.' }
      ]
    }
  };
  app.store.put('runs', old);
  app.store.put('local_settings', { ...copy, reviewRunId: old.id });
  assert.ok(row().verificationOnly);
  if (!fault) {
    await verifyCopyRoute(app, p, get(), () => {});
    assert.equal(row().signingOnly, true);
    assert.throws(() => start(true), /Select one reconciliation/);
  }
  const done = Promise.withResolvers();
  app.queue.kick = () => done.resolve();
  start();
  await done.promise;
  const result = app.autopilot.status(p.id);
  const next = get();
  assert.equal(
    next?.preparation?.status,
    fault ? 'held' : 'passed',
    JSON.stringify([result.stopReason, result.checks, next?.message])
  );
  assert.equal(row().status, 'held');
  assert.equal(app.store.get('local_settings', 'app-check:g').operationId, 'prior');
  assert.deepEqual(next.bundle, copy.bundle);
  assert.equal(ticket.status, 'ready');
  assert.equal(app.store.all('runs').at(-1).id, old.id);
  assert.equal(calls.filter(c => c === '--force').length, ['coverage', 'source', 'stop'].includes(fault) ? 0 : 1);
  return { app, p, ticket, result, next, row, start };
}
test('L4 signs a separately rebuilt Git copy once, preserves the original and keeps spent live evidence held', async t => {
  const { app, p, ticket, result, next, row, start } = await signedMission(t);
  assert.equal(result.status, 'finished', result.stopReason);
  assert.equal(result.report.tokens, 0);
  assert.equal(result.checks[0].status, 'held');
  assert.equal(next.verificationRoute.kind, 'boundary-held');
  assert.equal(next.boundary.fixture, true);
  assert.equal(next.boundary.host, 8);
  assert.deepEqual(next.boundary.missing, ['caller', 'destination', 'replay', 'account']);
  assert.equal(next.preparation.bundle.build, '3');
  assert.equal(next.preparation.connectorFixture, true);
  assert.match(row().reason, /Build 3 needs permission evidence/);
  // Upgrade path for a signed receipt retained before boundary checks existed.
  const prior = { ...next };
  delete prior.boundary;
  app.store.put('local_settings', prior);
  assert.equal(row().boundaryOnly, true);
  const done = Promise.withResolvers();
  app.queue.kick = () => done.resolve();
  start();
  await done.promise;
  assert.equal(row().status, 'held');
  const replay = app.store.get('local_settings', next.id);
  assert.deepEqual(replay.preparation, next.preparation);
  assert.equal(replay.boundary.key, next.boundary.key);
  assert.equal(replay.boundary.fixture, true);
  assert.throws(() => start());
  const key = next.preparation.bundle.key;
  const signed = await candidateBundle(app, p.id, key);
  assert.notEqual(signed, await candidateBundle(app, p.id, next.bundle.key));
  assert.match(
    String(evidencePanel({ groups: [next], tickets: [ticket] }, p, String)),
    /Show signed Build 3 in Finder/
  );
  const plan = project => signingPlan(project, ticket, next, next.verification.route);
  assert.ok(plan(p));
  for (const change of [
    { autonomy: 'L3' },
    { signing: null },
    { signing: { ...p.signing, approvedBy: 'worker' } },
    { testProfile: { ...p.testProfile, autoVerify: false } },
    { permissions: [] }
  ])
    assert.equal(plan({ ...p, ...change }), undefined);
  await writeFile(join(signed, 'Contents/signed'), 'tampered');
  await assert.rejects(candidateBundle(app, p.id, key), /changed/);
});
for (const fault of ['coverage', 'source', 'stop', 'fixture', 'identity', 'tamper', 'stale'])
  test('L4 signed preparation stops on ' + fault, async t => {
    await signedMission(t, fault);
  });

test('L4 scoped access requires separate consent, a selected online mission and a fresh account-bound receipt', async t =>
  scopedMission(t, false));
test('L4 recovers one confirmed pre-dispatch failure with fresh consent and full account binding', async t =>
  scopedMission(t, true));
import { prepareWorkspace } from '../lib/ticket-folder.mjs';
import { blockers } from '../lib/planning.mjs';
import { evidencePlan } from '../lib/evidence-reconciliation.mjs';
test('L4 advances the reviewed tree immediately when signed evidence completes the last gate', async t =>
  scopedMission(t, false, 'immediate'));
test('L4 reconciles saved evidence offline after revocation and isolates original private files', async t =>
  scopedMission(t, true, 'offline'));
test('L4 preserves the original and the queue if installation fails', async t => scopedMission(t, false, 'rollback'));
async function scopedMission(t, retry, mode = '') {
  const { app, p, ticket, next, row, start } = await signedMission(t, '', true, false, !!mode);
  assert.equal(next.boundary.status, 'passed');
  assert.equal(next.verificationRoute.kind, 'permission');
  const api = createAppCheckRoutes(app),
    path = '/api/tickets/' + ticket.id + '/app-connector/testing';
  const preview = await api('GET', path);
  assert.equal(preview.enabled, false);
  const markup = policy =>
    appConnectorMarkup(
      { ...ticket, verificationRoute: next.verificationRoute, testingPermission: policy },
      { projects: [p] }
    );
  assert.match(markup(preview), /Review signed-in testing/);
  const consent = { enabled: true, approve: true, preview: preview.preview, version: preview.version };
  await assert.rejects(api('POST', path, { ...consent, approve: false }), /approve/);
  let policy = await api('POST', path, consent);
  assert.match(markup(policy), /Revoke testing access/);
  assert.equal(policy.remaining, 3);
  assert.equal(row().testingVersion, policy.version);
  assert.throws(() => start(), /Local-only/);
  const approve = () => {
    const r = app.store.get('runs', next.reviewRunId);
    r.review = { verdict: 'approve', findings: [], criteria: [{ id: 'AC1', status: 'met', evidence: 'feature.py:1' }] };
  };
  if (mode === 'immediate') approve();
  let launches = 0,
    sent = 0;
  app.scopedTestTransport = {
    verify: async () => {},
    spawnImpl: (_file, args, options) => {
      assert.equal(options.env.PEYTON_TEST_ROOT, ticket.workCopy.path);
      launches++;
      assert.ok(args.includes('--scoped-testing'));
      const input = new PassThrough(),
        output = new PassThrough(),
        child = Object.assign(new EventEmitter(), { stdio: [null, null, null, input, output] });
      const emit = frame => output.write(JSON.stringify(frame) + '\n');
      queueMicrotask(() => {
        if (retry && launches === 1) {
          child.emit('exit', 1);
          return;
        }
        emit({
          type: 'hello',
          protocol: 'peyton-app-check-v1',
          bundleId: 'local.peyton.mail',
          build: '3',
          version: '1.0.0',
          mode: 'live',
          accountBinding: 'b'.repeat(64)
        });
        emit({ type: 'state', state: 'ready' });
      });
      input.on('data', async data => {
        sent++;
        const req = JSON.parse(data);
        assert.equal(req.accountBinding, 'b'.repeat(64));
        assert.equal(app.store.get('local_settings', 'testing-use:' + req.id).status, 'attempted');
        const bytes = Buffer.from('fixture');
        await writeFile(join(req.directory, req.name), bytes, { flag: 'wx' });
        emit({
          type: 'result',
          id: req.id,
          code: 'passed',
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          readPreserved: true,
          labelsPreserved: true,
          starsPreserved: true
        });
      });
      return child;
    }
  };
  const projects = createProjectsRoutes(app),
    endpoint = '/api/projects/' + p.id + '/autopilot';
  const launch = async () => {
    const done = Promise.withResolvers();
    app.queue.kick = () => done.resolve();
    await projects('POST', endpoint, {
      action: 'start',
      plan: (await projects('GET', endpoint, {})).plan,
      selection: [{ ticketId: ticket.id, queueVersion: row().queueVersion }],
      maxMinutes: 1,
      maxTokens: 1000
    });
    await done.promise;
    const result = app.autopilot.status(p.id);
    assert.equal(result.status, 'finished', result.stopReason);
    return result;
  };
  if (retry) {
    await launch();
    assert.equal(sent, 0);
    assert.equal(row().status, 'held');
    await api('POST', path, { enabled: false, version: policy.version });
    const held = await api('GET', path);
    assert.equal(held.attempted, 'launching');
    assert.equal(held.canRetry, true);
    assert.match(markup(held), /Review one fresh launch/);
    const approval = { enabled: true, approve: true, preview: held.preview, version: held.version };
    await assert.rejects(api('POST', path, approval), /approve/);
    policy = await api('POST', path, { ...approval, retryLaunch: true });
    assert.ok(policy.singleLaunch && policy.usable && policy.remaining === 1);
    assert.throws(() => start(), /Local-only/);
  }
  const result = await launch();
  assert.equal(launches, retry ? 2 : 1);
  assert.equal(sent, 1);
  if (mode !== 'immediate') {
    assert.equal(result.checks[0].status, 'held');
    assert.match(row().reason, /passed the signed-in attachment check/);
    assert.equal(row().status, 'held');
  }
  assert.equal(app.store.get('local_settings', 'app-check:g').operationId, 'prior');
  const revoked = await api('POST', path, { enabled: false, version: policy.version });
  assert.equal(revoked.enabled, false);
  assert.equal(revoked.attempted, 'passed');
  assert.equal(revoked.canRetry, false);
  if (!mode) return;
  const { store } = app,
    all = store.all('tickets');
  const dep = {
    id: 'dependent',
    projectId: p.id,
    dependencies: [ticket.id],
    status: 'inbox',
    phases: [{ id: 'd', name: 'Build', status: 'pending' }],
    questions: []
  };
  const copy = () => store.get('local_settings', 'working-copy:' + ticket.id);
  if (mode !== 'immediate') {
    approve();
    assert.ok(row().evidence);
    const record = copy();
    const evidence = (c = record, a = ticket) => evidencePlan(store, p, a, c);
    assert.ok(evidence());
    assert.ok(!evidence({ ...record, source: 'different' }));
    assert.ok(!evidence(record, { ...ticket, questions: [{ answer: '' }] }));
    assert.ok(!evidence(record, { ...ticket, phases: [...ticket.phases, { name: 'Manual', status: 'pending' }] }));
    const op = store.get('local_settings', evidence().operation);
    for (const change of [
      { account: null },
      { appHash: 'other' },
      { build: '4' },
      { status: 'attempted' },
      { boundary: 'changed' }
    ]) {
      store.put('local_settings', { ...op, ...change });
      assert.ok(!evidence());
    }
    store.put('local_settings', op);
    assert.deepEqual(
      dispatchBlockers(dep, all, p).map(a => a.id),
      [ticket.id]
    );
    all.push(dep);
    const done = Promise.withResolvers();
    app.queue.kick = () => done.resolve();
    if (mode === 'rollback') {
      const put = store.put;

      store.put = (table, row) => {
        if (row.evidenceReconciliation) throw Error('Storage unavailable');
        return put(table, row);
      };
    }
    start();
    await done.promise;
    const final = app.autopilot.status(p.id);
    if (mode === 'rollback') {
      assert.equal(final.status, 'stopped');
      assert.ok(row().evidence);
      assert.equal(ticket.status, 'ready');
      assert.equal(await readFile(join(ticket.workCopy.path, 'private.bin'), 'utf8'), 'untracked');
      await validateCopy(app, copy());
      return;
    }
    assert.equal(final.status, 'finished', final.stopReason);
    assert.deepEqual(final.checks[0].impact, { cleared: [dep.id], unlocked: [dep.id] });
  }
  assert.equal(sent, 1);
  assert.equal(row().status, 'review');
  assert.equal(ticket.phases.length, 2);
  assert.ok(verifiedForDependents(ticket));
  assert.deepEqual(dispatchBlockers(dep, all, p), []);
  assert.ok(blockers(dep, all).some(a => a.id === ticket.id));
  assert.equal(await readFile(join(ticket.workCopy.path, 'lib.py'), 'utf8'), 'parent + child');
  assert.equal(await readFile(join(p.path, 'lib.py'), 'utf8'), 'base');
  assert.equal(await readFile(join(copy().adopted.backup, 'private.bin'), 'utf8'), 'untracked');
  assert.deepEqual(
    (await workspaceChanges({ dataDir: app.dataDir, projectId: p.id, ticketId: ticket.id, folder: p.path })).map(
      a => a.path
    ),
    ['feature.py']
  );
  await candidateBundle(app, p.id, next.preparation.bundle.key);
  const dependent = await prepareWorkspace({ dataDir: app.dataDir, project: p, ticket: dep, tickets: all, app });
  assert.equal(await readFile(join(dependent.path, 'lib.py'), 'utf8'), 'parent + child');
  assert.equal(await readFile(join(dependent.path, 'feature.py'), 'utf8'), 'new feature');
  await assert.rejects(readFile(join(dependent.path, 'private.bin')), { code: 'ENOENT' });
  assert.match(markup(revoked), /passed the account check/);
  await writeFile(join(ticket.workCopy.path, 'feature.py'), 'changed');
  await assert.rejects(candidateBundle(app, p.id, next.preparation.bundle.key), /changed/);
}

function fixtureReplies(env, build) {
  const frames = JSON.parse(env.PEYTON_CONNECTOR_FIXTURES);
  return frames.map(frame => ({
    id: frame.id,
    passed: frame.root === env.PEYTON_TEST_ROOT,
    hello: {
      type: 'hello',
      protocol: frame.protocol,
      bundleId: 'local.peyton.mail',
      mode: 'fixture',
      version: '1.0.0',
      build,
      ...(frame.accountBinding ? { accountBinding: frame.accountBinding } : {})
    }
  }));
}

async function correctionMission(t, fault = '') {
  const findings = [
    'auto-fix',
    'rejected-again',
    'fresh-budget',
    'unchanged-fix',
    'out-of-scope',
    'failed-after-review'
  ].includes(fault);
  const f = await signedMission(
    t,
    '',
    n => n >= 4 && !['missing', 'yield-missing'].includes(fault) && !(n === 5 && fault === 'signed'),
    fault === 'test-first'
  );
  const { app, p, ticket, start, row, next } = f;
  const calls = [];
  const environment = fault === 'failed-environment';
  const improving = fault === 'improving';
  const checkRepair = [
    'failed-environment',
    'improving',
    'failed-after-review',
    'failed-twice',
    'failed-legacy',
    'failed-handshake'
  ].includes(fault);
  if (checkRepair) {
    const command = app.verificationOptions.commandImpl;
    app.verificationOptions.diagnosticRoot = app.dataDir;
    app.verificationOptions.commandImpl = async (argv, options) => {
      const source = await readFile(join(options.root, 'lib.py'), 'utf8').catch(() => '');
      const eligible = source.includes(fault === 'failed-after-review' ? 'guards' : 'corrected');
      if (environment && eligible && !source.includes('retested') && argv[0] === 'test') {
        if (options.root.endsWith('/alternate')) return { passed: true, exitCode: 0, log: '4 passed' };
        return {
          passed: false,
          exitCode: 1,
          error: '',
          log: 'FAIL: test_folder (example.Suite)\nAssertionError: Error raised at top level: main.(unknown context at $abc).FileError.invalidPath(SECRET_PAYLOAD)\nRan 4 tests in 0.1s\nFAILED (failures=1)'
        };
      }
      if (improving && eligible && argv[0] === 'test') {
        const remaining = 3 - (source.match(/retested/g)?.length ?? 0);
        if (remaining > 0)
          return {
            passed: false,
            exitCode: 1,
            error: '',
            log:
              ['test_folder', 'test_file', 'test_directory']
                .slice(0, remaining)
                .map(n => 'FAIL: ' + n + ' (suite)')
                .join('\n') +
              '\nAssertionError: NSCocoaErrorDomain Code=513\nRan 4 tests in 0.1s\nFAILED (failures=' +
              remaining +
              ')'
          };
      }
      if (
        eligible &&
        fault !== 'failed-handshake' &&
        argv[0] === 'test' &&
        (!source.includes('retested') || fault === 'failed-twice')
      )
        return {
          passed: false,
          exitCode: 1,
          error: '',
          log: 'FAIL: test_folder (example.Suite)\nAssertionError: NSCocoaErrorDomain Code=513 /private/tmp/secret-path\nRan 4 tests in 0.1s\nFAILED (failures=1)'
        };
      const result = await command(argv, options);
      if (fault === 'failed-handshake' && eligible && !source.includes('retested') && options.connectorEnv) {
        const file = join(options.output, 'report.json');
        const report = JSON.parse(await readFile(file, 'utf8'));
        report.connectorCompatibility[0].hello.accountBinding = 'a'.repeat(64);
        await writeFile(file, JSON.stringify(report));
      }
      return result;
    };
  }
  app.providers = {
    get: () => ({
      run: async req => {
        calls.push(req);
        req.onEvent({
          type: 'usage',
          usage: { input_tokens: fault === 'fresh-budget' && calls.length === 2 ? 110000 : 1000, output_tokens: 500 }
        });
        if (req.run.failedCheck) {
          assert.match(req.prompt, /PEYTON_CONNECTOR_FIXTURES/);
          if (environment) {
            assert.match(req.prompt, /FileError.invalidPath/);
            assert.match(req.prompt, /outputSensitive.*true/);
            assert.doesNotMatch(req.prompt, /SECRET_PAYLOAD/);
            assert.equal(req.run.focusedRepair, true);
          } else if (fault !== 'failed-handshake') {
            assert.match(req.prompt, /test_folder/);
            assert.match(req.prompt, /PEYTON_TEST_OUTPUT_DIR/);
            assert.doesNotMatch(req.prompt, /secret-path/);
          }
          const file = join(req.directory, 'lib.py');
          await writeFile(file, (await readFile(file, 'utf8')) + ' + retested');
          return { outcome: 'completed', summary: 'Repaired check', questions: [], deliverables: [] };
        }
        if (findings && req.run.type === 'review' && (calls.length === 2 || fault === 'rejected-again'))
          return {
            verdict: 'changes_requested',
            summary: 'Correct the three guards',
            criteria: [1, 2, 3, 4].map(n => ({
              id: 'AC' + n,
              status: n === 1 ? 'not_met' : 'met',
              evidence: 'Implementation accepts invalid input'
            })),
            findings: ['caller', 'replay', 'upgrade'].map((name, i) => ({
              severity: 'blocker',
              file: fault === 'out-of-scope' ? '../outside.py' : 'lib.py',
              line: 1,
              breaks: i === 2 ? 'Existing one-shot frames remain compatible.' : 'AC' + (i + 1),
              issue: name + ' guard is missing',
              fix: 'Implement ' + name + ' guard'
            }))
          };
        if (findings && req.run.type === 'execute' && calls.length > 2) {
          assert.equal(await readFile(join(req.directory, 'lib.py'), 'utf8'), 'parent + child + corrected');
          assert.equal(req.run.allocation.stage, 'implementation');
          for (const name of ['caller', 'replay', 'upgrade'])
            assert.ok(req.prompt.includes('Implement ' + name + ' guard'));
          if (fault !== 'unchanged-fix')
            await writeFile(join(req.directory, 'lib.py'), 'parent + child + corrected + guards');
          if (fault === 'auto-fix') {
            req.onEvent({ type: 'file_change', status: 'completed' });
            req.onEvent({ type: 'usage', usage: { input_tokens: 55000, output_tokens: 500 }, limitReached: true });
            req.signal.throwIfAborted();
          }
          return { outcome: 'completed', summary: 'Guards revised', questions: [], deliverables: [] };
        }
        if (req.run.type === 'review')
          return {
            summary: 'Correction checked',
            verdict: 'approve',
            findings: [],
            criteria: [1, 2, 3, 4].map(n => ({
              id: 'AC' + n,
              status: fault === 'review' && n === 2 ? 'unclear' : 'met',
              evidence: 'lib.py:1'
            }))
          };
        if (fault === 'redirect') {
          if (calls.length === 1) {
            for (let i = 0; i < 3; i++)
              req.onEvent({
                type: 'command_execution',
                itemId: String(i),
                text: 'cat lib.py',
                status: 'completed',
                exitCode: 0
              });
            assert.equal(req.run.repairLimit, 1);
            req.onEvent({ type: 'usage', usage: { input_tokens: 30000, output_tokens: 500 }, limitReached: true });
            throw Error('Yielded');
          }
          assert.match(req.prompt, /host runs checks/);
          assert.equal(req.run.allocation.available, 169500);
        }
        if (
          ['partial', 'exhausted', 'unsafe', 'stale', 'test-first', 'yield', 'yield-missing', 'stop', 'total'].includes(
            fault
          ) &&
          calls.length === 1
        ) {
          req.onEvent({ type: 'command_execution', text: "sed -n '1,2p' lib.py", status: 'completed', exitCode: 0 });
          if (['partial', 'stale', 'yield', 'yield-missing', 'stop', 'total'].includes(fault)) {
            await writeFile(join(req.directory, 'lib.py'), 'def check_connector(): pass');
            req.onEvent({ type: 'file_change', status: 'completed' });
          }
          if (fault === 'test-first') {
            await writeFile(join(req.directory, 'test_contract.swift'), 'check(true)\ncheck(boundary())');
            req.onEvent({ type: 'command_execution', text: 'edit tests', status: 'completed', exitCode: 0 });
          }
          if (fault === 'unsafe') await writeFile(join(req.directory, 'build.sh'), 'unapproved');
          const used = ['partial', 'stale'].includes(fault) ? 160000 : fault === 'total' ? 200000 : 100000;
          req.onEvent({ type: 'usage', usage: { input_tokens: used, output_tokens: 1 }, limitReached: true });
          if (fault === 'stop') app.active.values().next().value.abort();
          throw Error('Stopped');
        }
        if (fault === 'exhausted') {
          const content = await readFile(join(req.directory, 'lib.py'), 'utf8');
          assert.equal(content, 'parent + child');
          assert.match(req.prompt, /priorReads":1/);
          assert.match(req.prompt, /previousRun/);
          req.onEvent({ type: 'usage', usage: { input_tokens: 100000, output_tokens: 1 }, limitReached: true });
          throw Error('Stopped');
        }
        if (fault === 'test-first') {
          assert.match(await readFile(join(req.directory, 'test_contract.swift'), 'utf8'), /check\(boundary/);
          assert.equal(req.run.allocation.stage, 'tests');
        }
        if (fault === 'budget') {
          req.onEvent({ type: 'usage', usage: { input_tokens: req.run.tokenAllowance, output_tokens: 1 } });
          req.signal.throwIfAborted();
        }
        if (fault !== 'noop')
          await writeFile(
            join(req.directory, 'lib.py'),
            'parent + child + corrected' + (environment ? ' + realpath(folder)' : '')
          );
        if (fault === 'failed-legacy' || environment) {
          req.onEvent({ type: 'file_change', status: 'completed' });
          req.onEvent({ type: 'usage', usage: { input_tokens: 120000, output_tokens: 500 }, limitReached: true });
          req.signal.throwIfAborted();
        }
        return { outcome: 'completed', summary: 'Edited', questions: [], deliverables: [] };
      }
    })
  };
  if (fault === 'legacy') {
    const id = 'verification-repair:' + next.boundary.key;
    const run = {
      id: 'legacy',
      type: 'execute',
      projectId: p.id,
      ticketId: ticket.id,
      revision: ticket.revision,
      verificationRepair: next.boundary.key,
      missionId: 'former',
      status: 'cancelled',
      events: [],
      usage: { inputTokens: 150000, outputTokens: 1000 }
    };
    app.store.put('runs', run);
    app.store.put('local_settings', {
      id,
      projectId: p.id,
      ticketId: ticket.id,
      runId: run.id,
      missionId: 'former',
      stage: 'implementation',
      status: 'held',
      resumedFrom: 'first',
      unsafe: true
    });
    assert.equal(row().status, 'held');
    for (let i = 0; i < 3; i++)
      app.store.appendRunEvent(run.id, {
        type: 'command_execution',
        status: 'completed',
        exitCode: 0,
        text: 'cat lib.py'
      });
    app.store.appendRunEvent(run.id, {
      type: 'usage',
      limitReached: true,
      usage: { input_tokens: 150000, output_tokens: 1000 }
    });
    assert.equal(row().correction.resume.clean, true);
  }
  assert.equal(row().correction.key, next.boundary.key);
  const plan = missionReadiness(app, p).plan,
    selection = [{ ticketId: ticket.id, queueVersion: row().queueVersion }];
  assert.throws(() => app.autopilot.start(p.id, { plan, selection, maxTokens: 200000 }), /local testing/);
  assert.throws(
    () =>
      app.autopilot.start(p.id, {
        plan,
        selection,
        offlineRecovery: true,
        localWorkers: true,
        subscriptionOnly: true,
        maxTokens: 95000
      }),
    /96,000/
  );
  const done = Promise.withResolvers();
  app.queue.kick = () => done.resolve();
  const projects = createProjectsRoutes(app),
    endpoint = '/api/projects/' + p.id + '/autopilot';
  const preview = await projects('GET', endpoint, {});
  const body = {
    action: 'start',
    selection,
    offlineRecovery: true,
    subscriptionOnly: true,
    localWorkers: true,
    maxMinutes: 5,
    maxTokens: 200000,
    ticketTokens: 200000,
    plan: preview.plan
  };
  await assert.rejects(projects('POST', endpoint, { ...body, plan: preview.plan.slice(0, -1) }), /plan changed/);
  await projects('POST', endpoint, body);
  await done.promise;
  const result = app.autopilot.status(p.id);
  const copy = app.store.get('local_settings', next.id);
  const attempt = app.store.get('local_settings', 'verification-repair:' + next.boundary.key);
  if (checkRepair) {
    if (environment) {
      // Model a pre-comparison editor that yielded with no draft.
      const parent = structuredClone(attempt);
      delete parent.failure.exception;
      const sha = parent.checkpoint.sha;
      const run = app.store.get('runs', parent.runId);
      app.store.put('runs', { ...run, id: 'paused-editor', failedCheck: sha });
      app.store.put('local_settings', { ...parent, id: parent.id + ':prior:' + parent.missionId + ':failed:' + sha });
      const paused = {
        ...parent,
        stage: 'implementation',
        failedCheck: sha,
        checkpoint: undefined,
        draft: undefined,
        failure: undefined,
        diagnosedFailure: parent.failure,
        diagnosis: { source: parent.source },
        runId: 'paused-editor',
        resumedFrom: parent.runId,
        steps: [{ sha, kind: 'checks' }],
        failureHistory: [parent.failure]
      };
      for (const patch of [
        { unsafe: true },
        { interrupted: true },
        { draft: { sha } },
        { focusedRetry: 'already' },
        { steps: [] }
      ]) {
        app.store.put('local_settings', { ...paused, ...patch });
        assert.equal(row().status, 'held');
      }
      app.store.put('local_settings', paused);
      assert.equal(row().correction?.resume?.stalledRun, paused.runId);
      const again = Promise.withResolvers();
      app.queue.kick = () => again.resolve();
      start();
      await again.promise;
    }
    if (fault === 'failed-legacy') {
      assert.equal(calls.length, 1);
      assert.equal(attempt.failure.tests[0], 'test_folder');
      assert.equal(row().correction.resume.failedCheck, attempt.checkpoint.sha);
      const legacy = { ...attempt, source: undefined, failure: undefined, verifiedDraft: undefined };
      legacy.reason = 'Reconciled checks incomplete. ' + p.testProfile.commands.find(c => c.kind === 'test').name;
      app.store.put('local_settings', legacy);
      assert.equal(row().status, 'held');
      app.store.put('local_settings', { ...legacy, verifiedDraft: attempt.draft.sha });
      const done = Promise.withResolvers();
      app.queue.kick = () => done.resolve();
      start();
      await done.promise;
    }
    const last = app.store.get('local_settings', attempt.id);
    assert.equal(
      calls.filter(r => r.run.failedCheck).length,
      improving ? 3 : 1,
      JSON.stringify([last.reason, last.stage, result.checks])
    );
    assert.equal(row().status, 'held');
    assert.equal(
      last.status,
      fault === 'failed-twice' ? 'held' : 'passed',
      JSON.stringify([last.reason, last.stage, result.checks])
    );
    if (improving) {
      assert.deepEqual(
        last.failureHistory.map(f => f.failures),
        [3, 2, 1]
      );
      assert.equal(last.steps.length, 3);
      assert.equal(result.report.tokens, 7500);
      const repo = await repository(app.dataDir, p.id);
      for (const [i, step] of last.steps.entries()) {
        const nextSha = last.steps[i + 1]?.sha ?? last.checkpoint.sha;
        assert.ok((await repo.git('show', '-s', '--format=%P', nextSha)).split(' ').includes(step.sha));
      }
    }
    if (fault === 'failed-twice') {
      assert.match(last.reason, /previous failure returned/);
      assert.equal(calls.length, 2);
      assert.match(last.reason, /test_folder/);
      assert.equal(copy.preparation.bundle.build, '3');
    } else {
      assert.equal(calls.at(-1).run.type, 'review');
      assert.match(calls.at(-1).prompt, /retested/);
      assert.equal(calls.at(-1).run.reviewOf.round, findings ? 2 : 1);
    }
    return;
  }
  if (findings) {
    assert.equal(result.status, 'finished', result.stopReason);
    if (fault === 'out-of-scope') {
      assert.equal(calls.length, 2);
      assert.equal(row().status, 'held');
      return;
    }
    if (fault === 'fresh-budget') {
      assert.equal(calls.length, 2);
      assert.equal(row().correction.resume.count, 3);
      assert.equal(row().correction.resume.reviewedFix, attempt.checkpoint.sha);
      const selected = missionReadiness(app, p).plan;
      const review = app.store.get('runs', attempt.reviewRunId);
      review.review.findings[0].issue += ' (updated)';
      assert.throws(
        () =>
          app.autopilot.start(p.id, {
            ...body,
            plan: selected,
            selection: [{ ticketId: ticket.id, queueVersion: row().queueVersion }]
          }),
        /Review current tickets/
      );
      const resumed = Promise.withResolvers();
      app.queue.kick = () => resumed.resolve();
      start();
      await resumed.promise;
    }
    const last = app.store.get('local_settings', attempt.id);
    assert.equal(
      calls.length,
      fault === 'unchanged-fix' ? 3 : 4,
      JSON.stringify([last.reason, last.stage, result.checks])
    );
    assert.equal(row().status, 'held');
    assert.equal(last.previousReview, calls[1].run.id);
    assert.equal(last.findingCount, 3);
    assert.equal(last.reviewedFix, calls[1].run.reviewOf.workingCopy);
    assert.equal(calls[2].run.previousReview, last.previousReview);
    if (fault !== 'unchanged-fix') {
      assert.equal(calls[3].run.reviewOf.round, 2);
      assert.equal(calls[3].run.reviewOf.base, next.checkpoint.sha);
      assert.equal(calls[3].run.allowEdits, false);
      assert.match(calls[3].prompt, /upgrade guard is missing/);
      assert.match(calls[3].prompt, /parent \+ child \+ corrected \+ guards/);
      const repo = await repository(app.dataDir, p.id);
      assert.ok(
        (await repo.git('show', '-s', '--format=%P', last.checkpoint.sha)).split(' ').includes(last.reviewedFix)
      );
    }
    const updated = app.store.get('local_settings', next.id);
    if (fault === 'auto-fix' || fault === 'fresh-budget') {
      assert.equal(last.status, 'passed', last.reason);
      assert.equal(updated.boundary.status, 'passed');
      assert.equal(updated.preparation.bundle.build, '6');
      assert.equal(app.autopilot.status(p.id).report.tokens, fault === 'auto-fix' ? 60000 : 3000);
    } else {
      assert.equal(last.status, 'held');
      assert.deepEqual(updated.preparation, next.preparation);
    }
    assert.equal(ticket.verified, undefined);
    assert.equal(await readFile(join(p.path, 'lib.py'), 'utf8'), 'base');
    assert.equal(app.store.get('local_settings', 'app-check:g').operationId, 'prior');
    return;
  }
  assert.equal(
    attempt?.status,
    fault && !['redirect', 'legacy', 'yield'].includes(fault) ? 'held' : 'passed',
    JSON.stringify([attempt?.reason, attempt?.stage, result.stopReason, result.checks])
  );
  if (['stop', 'total', 'yield-missing'].includes(fault)) {
    assert.equal(calls.length, 1);
    assert.deepEqual(copy.preparation, next.preparation);
    assert.equal(attempt.reviewRunId, undefined);
    if (fault === 'yield-missing') {
      assert.equal(attempt.proof.status, 'held');
      assert.equal(row().status, 'held');
    } else {
      assert.equal(attempt.checkpoint, undefined);
      if (fault === 'stop') assert.equal(row().status, 'held');
    }
    return { ...f, attempt, copy, calls, result };
  }
  if (fault === 'redirect') {
    assert.equal(calls.length, 3);
    assert.equal(result.report.tokens, 33500);
    assert.equal(attempt.redirectedFrom, calls[0].run.id);
    assert.equal(row().status, 'held');
    return { ...f, attempt, copy, calls, result };
  }
  if (['partial', 'exhausted', 'stale', 'test-first'].includes(fault)) {
    if (fault === 'test-first') assert.equal(attempt.draft?.testsOnly, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(copy.preparation, next.preparation);
    assert.equal(row().status, 'ready', JSON.stringify(attempt));
    assert.equal(row().correction.resume.runId, calls[0].run.id);
    assert.equal(Boolean(row().correction.resume.draft), fault !== 'exhausted');
    if (fault === 'partial') {
      // Older versions could lose the handoff even on a resumed worker.
      app.store.put('local_settings', { ...attempt, resumedFrom: 'earlier' });
      assert.equal(row().correction.resume.verifyOnly, true);
      assert.match(row().reason, /No implementation worker/);
    }
    if (attempt.draft) {
      const repo = await repository(app.dataDir, p.id);
      assert.ok(!Object.values(await repo.refs()).includes(attempt.draft.sha));
      const ref = 'refs/peyton-drafts/' + next.boundary.key;
      assert.equal(await repo.git('rev-parse', ref), attempt.draft.sha);
      if (fault === 'stale') await repo.git('update-ref', ref, next.checkpoint.sha, attempt.draft.sha);
    }
    await assert.rejects(projects('POST', endpoint, body), /plan changed/);
    const resumed = Promise.withResolvers();
    app.queue.kick = () => resumed.resolve();
    start();
    await resumed.promise;
    assert.equal(row().status, 'held');
    const latest = app.store.get('local_settings', attempt.id);
    assert.equal(latest.resumedFrom, calls[0].run.id);
    assert.equal(latest.status, ['partial', 'test-first'].includes(fault) ? 'passed' : 'held', JSON.stringify(latest));
    assert.equal(calls.length, fault === 'stale' ? 1 : fault === 'test-first' ? 3 : 2);
    if (fault === 'partial') {
      assert.equal(calls[1].run.type, 'review');
      assert.equal(latest.verifiedDraft, attempt.draft.sha);
      assert.equal(app.autopilot.status(p.id).report.tokens, 1500);
    }
    assert.equal(ticket.verified, undefined);
    assert.equal(await readFile(join(p.path, 'lib.py'), 'utf8'), 'base');
    return { ...f, attempt, copy, calls, result };
  }
  assert.equal(row().status, 'held');
  assert.equal(result.offlineRecovery, true);
  assert.equal(ticket.verified, undefined);
  assert.equal(app.store.get('local_settings', 'app-check:g').operationId, 'prior');
  assert.equal(await readFile(join(p.path, 'lib.py'), 'utf8'), 'base');
  assert.equal(await readFile(join(ticket.workCopy.path, 'lib.py'), 'utf8'), 'base');
  assert.throws(() => start());
  assert.equal(calls.length, ['noop', 'missing', 'budget', 'unsafe'].includes(fault) ? 1 : 2);
  if (fault && !['legacy', 'yield'].includes(fault)) assert.deepEqual(copy.preparation, next.preparation);
  return { ...f, attempt, copy, calls, result };
}
for (const fault of [
  'failed-environment',
  'improving',
  'failed-after-review',
  'failed-twice',
  'failed-legacy',
  'failed-handshake'
])
  test('local check repair · ' + fault, async t => {
    await correctionMission(t, fault);
  });
for (const fault of ['auto-fix', 'rejected-again', 'fresh-budget', 'unchanged-fix', 'out-of-scope'])
  test('review findings drive one pinned correction and fresh review · ' + fault, async t => {
    await correctionMission(t, fault);
  });
test('L4 corrects a held signed copy once, independently reviews the correction and rechecks the new signed app', async t => {
  const { app, p, copy, next, calls, result } = await correctionMission(t);
  assert.equal(result.status, 'finished');
  assert.equal(result.report.tokens, 3000);
  assert.equal(calls[0].run.allowEdits, true);
  assert.match(calls[0].prompt, /App connector rejects an untrusted caller/);
  assert.doesNotMatch(calls[0].prompt, /private.bin|app-check:g/);
  assert.equal(calls[1].run.allowEdits, false);
  assert.equal(calls[1].run.benchmarkTextOnly, true);
  assert.equal(copy.verificationRoute.kind, 'permission');
  assert.equal(copy.boundary.status, 'passed');
  assert.equal(copy.preparation.bundle.build, '5');
  assert.equal(copy.correction.parent, next.checkpoint.sha);
  assert.notEqual(copy.checkpoint.sha, next.checkpoint.sha);
  await candidateBundle(app, p.id, next.preparation.bundle.key);
  await candidateBundle(app, p.id, copy.preparation.bundle.key);
});
for (const fault of ['noop', 'budget', 'missing', 'review', 'signed', 'unsafe'])
  test('verification correction preserves the original and prevents another worker after ' + fault, async t => {
    await correctionMission(t, fault);
  });
test('a worker yield verifies the private checkpoint and uses the review reserve in the same mission', async t => {
  const { calls, attempt, result, copy, app } = await correctionMission(t, 'yield');
  assert.equal(result.status, 'finished');
  assert.equal(result.report.tokens, 101501);
  assert.equal(app.store.get('runs', calls[0].run.id).status, 'cancelled');
  assert.equal(calls[1].run.type, 'review');
  assert.equal(calls[1].run.tokenAllowance, 99999);
  assert.equal(calls[1].run.allowEdits, false);
  assert.equal(attempt.verifiedDraft, attempt.draft.sha);
  assert.equal(copy.source, attempt.draft.source);
  assert.equal(copy.boundary.status, 'passed');
});
for (const fault of ['stop', 'total', 'yield-missing'])
  test('a worker yield never reviews after ' + fault, async t => {
    await correctionMission(t, fault);
  });
test('a saved implementation gets one verification-only continuation without redispatching the editor', async t => {
  await correctionMission(t, 'partial');
});
test('a budget stop before edits reuses source locations once and never loops', async t => {
  await correctionMission(t, 'exhausted');
});
test('a replaced draft ref stops a continuation before dispatch', async t => {
  await correctionMission(t, 'stale');
});
test('a test-first checkpoint survives interruption and requires a separately reviewed implementation', async t => {
  await correctionMission(t, 'test-first');
});
test('repeated reads yield to one directed implementation turn under the original budget', async t => {
  await correctionMission(t, 'redirect');
});
test('a discarded legacy attempt needs evidence of a budgeted read loop and restarts only on clean source', async t => {
  const { attempt, calls, copy } = await correctionMission(t, 'legacy');
  assert.equal(attempt.directed, true);
  assert.match(calls[0].prompt, /host runs checks/);
  assert.equal(copy.boundary.status, 'passed');
});

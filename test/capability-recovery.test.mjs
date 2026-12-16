import { png } from './fixture-png.mjs';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { missionForm } from '../public/autonomy.js';
import { nativeObstacle, evidenceGap } from '../lib/native-recovery.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
const blocker = {
  kind: 'capability_unavailable',
  owner: 'peyton',
  reason: 'Signed app cannot launch in worker sandbox; Git metadata is protected.',
  nextAction: 'Use app-owned native runner and local source snapshot.'
};
// macOS CI runs this flow (source snapshots, checks, worker turns) in about 5s, so allow well beyond that.
async function until(fn, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw Error('Recovery timeout');
}
async function fixture(
  t,
  {
    pass = true,
    repeat = false,
    workerBlocker = blocker,
    isolation,
    folderAccess = 'read-write',
    attachments = [],
    editCopy = false
  } = {}
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-recovery-')));
  await writeFile(join(root, 'App.swift'), '// synthetic production source');
  let calls = 0,
    local = 0,
    prompt = '';
  const prompts = [];
  const app = createApp({
    dataDir: root + '-data',
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async input => {
        calls++;
        if (editCopy && calls === 1) await writeFile(join(input.directory, 'App.swift'), '// changed by the worker');
        prompt = input.prompt;
        prompts.push(input.prompt);
        return calls === 1 || repeat
          ? {
              outcome: 'blocked',
              blocker: workerBlocker,
              summary: 'Source built; app-owned checks needed.',
              deliverables: [],
              questions: [],
              permissionRequest: null
            }
          : {
              outcome: 'completed',
              summary: 'Reviewed app-owned exact-source evidence.',
              deliverables: [],
              questions: [],
              permissionRequest: null,
              blocker: null
            };
      }
    },
    verificationOptions: {
      commandImpl: async (_argv, { output }) => {
        local++;
        for (const file of attachments) await writeFile(join(output, file), png());
        await writeFile(
          join(output, 'report.json'),
          JSON.stringify({
            format: 'peyton-native-smoke',
            attachments: attachments.map(file => ({ file })),
            passed: pass,
            build: '44',
            version: '0.7.0',
            checks: [{ name: 'Synthetic mounted HTML preview', passed: pass }]
          })
        );
        return { passed: pass, exitCode: pass ? 0 : 1, log: 'Synthetic native execution', error: '' };
      }
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true }).then(() => rm(root + '-data', { recursive: true, force: true }));
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body ?? {})
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const project = await post('/api/projects', {
    name: 'Isolated recovery fixture',
    workspace: 'personal',
    path: root,
    folderAccess,
    ...(isolation ? { isolation } : {}),
    testProfile: {
      version: 1,
      enabled: true,
      autoVerify: true,
      completePhaseOnPass: false,
      sources: ['App.swift'],
      targets: ['App.swift'],
      native: { executable: 'App.swift' }
    }
  });
  const ticket = await post('/api/tickets', {
    projectId: project.id,
    title: 'Synthetic HTML preview',
    requirements: 'Implement synthetic preview',
    acceptance: 'Isolated preview passes',
    phases: ['Build', 'Verify'],
    provider: 'codex'
  });
  return {
    app,
    root,
    base,
    project,
    ticket,
    post,
    get calls() {
      return calls;
    },
    get local() {
      return local;
    },
    get prompt() {
      return prompt;
    },
    prompts
  };
}
test('blocked Build automatically hands native checks to Peyton, resumes worker and Verify, and preserves final acceptance', async t => {
  const f = await fixture(t);
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await until(() => f.app.store.get('queue', job.id).status === 'completed');
  const ticket = f.app.store.get('tickets', f.ticket.id),
    runs = f.app.store.all('runs');
  assert.equal(ticket.status, 'review');
  assert.equal(ticket.executionBlocker, undefined);
  assert.equal(ticket.questions.length, 0);
  assert.equal(f.calls, 3);
  assert.equal(f.local, 1);
  assert.deepEqual(
    runs.map(r => r.type),
    ['execute', 'verification', 'execute', 'execute']
  );
  assert.equal(runs[0].result.outcome, 'blocked');
  assert.equal(runs[1].recoveryOf, runs[0].id);
  assert.equal(runs[1].capabilityRecovery.phaseCompleted, false);
  assert.equal(ticket.capabilityRecoveryAttempts[0].status, 'passed');
  assert.match(f.prompt, /projectGit/);
  assert.match(f.prompt, /"nativeBuild":"44"/);
  assert.ok(runs[0].projectGit.commit);
});
test('failed app-owned native checks retain the blocker and never retry unchanged evidence', async t => {
  const f = await fixture(t, { pass: false });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await until(() => f.app.store.get('tickets', f.ticket.id).capabilityRecoveryAttempts?.[0]?.status === 'failed');
  await new Promise(r => setTimeout(r, 600));
  assert.equal(f.local, 1);
  assert.equal(f.calls, 1);
  assert.equal(f.app.store.get('tickets', f.ticket.id).condition, 'blocked');
  assert.equal(f.app.store.get('queue', job.id).status, 'paused');
  assert.match(f.app.store.get('queue', job.id).reason, /unchanged checks will not retry/);
});
test('repeated worker capability claims cannot create an automatic native retry loop', async t => {
  const f = await fixture(t, { repeat: true });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await until(() => f.calls === 2 && f.app.store.get('queue', job.id).status === 'paused');
  await new Promise(r => setTimeout(r, 600));
  assert.equal(f.local, 1);
  assert.equal(f.calls, 2);
  assert.equal(f.app.store.get('tickets', f.ticket.id).phases[0].status, 'pending');
});
test('an explicit global queue pause prevents autonomous recovery until dispatch is resumed', async t => {
  const f = await fixture(t);
  await f.post('/api/queue/settings', { paused: true });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(f.calls, 0);
  assert.equal(f.local, 0);
  await f.post('/api/queue/settings', { paused: false });
  await until(() => f.app.store.get('queue', job.id).status === 'completed');
  assert.equal(f.local, 1);
});

test("a worker saying Peyton must run native smoke on the new build gets Peyton's own check run, then is told not to rebuild", async t => {
  const f = await fixture(t, {
    workerBlocker: {
      kind: 'missing_request',
      owner: 'peyton',
      reason: 'I rebuilt the app; Peyton must run native smoke on build 45.',
      nextAction: 'Run the app-owned native check on the current build.'
    }
  });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await until(() => f.app.store.get('queue', job.id).status === 'completed');

  const runs = f.app.store.all('runs');
  assert.deepEqual(
    runs.map(r => r.type),
    ['execute', 'verification', 'execute', 'execute']
  );
  assert.equal(runs[1].recoveryOf, runs[0].id);
  assert.doesNotMatch(f.prompts[0], /peytonChecks/);
  assert.match(f.prompts[1], /"peytonChecks":\{"runId":"[^"]+"/);
  assert.match(f.prompts[1], /Do not rebuild, re-sign or re-archive the app/);
  assert.equal(runs[2].context.peytonChecks.runId, runs[1].id);
  assert.equal(runs[2].context.peytonChecks.nativeBuild, '44');
});

test('only Peyton-owned blockers that its own check run can clear start recovery', async () => {
  const { peytonRunsIt } = await import('../lib/server/decision-pump.mjs');
  assert.equal(peytonRunsIt(blocker), true);
  const ask = (kind, reason, owner = 'peyton') => peytonRunsIt({ kind, owner, reason, nextAction: '' });
  assert.equal(ask('missing_request', 'Peyton must run native smoke on build 45.'), true);
  assert.equal(ask('external_dependency', "Waiting for Peyton's checks on the new build."), true);
  assert.equal(ask('external_dependency', 'Waiting for the sandbox fix to merge.'), false);
  assert.equal(ask('missing_request', 'Peyton must run native smoke.', 'owner'), false);
});

test('recovery keys on the ticket’s own working copy, so it still runs after the worker edits that copy', async t => {
  const f = await fixture(t, { isolation: 'ticket', editCopy: true });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await until(() => f.app.store.get('queue', job.id).status === 'completed');
  assert.equal(f.local, 1);
  assert.equal(f.app.store.get('tickets', f.ticket.id).capabilityRecoveryAttempts[0].status, 'passed');
});
test('a recovery Peyton cannot start is explained on the queue entry and does not stall decision reviews', async t => {
  const f = await fixture(t, { folderAccess: 'read-only' });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await until(() => /^Peyton could not run its own checks/.test(f.app.store.get('queue', job.id).reason ?? ''));
  const entry = f.app.store.get('queue', job.id);
  assert.equal(entry.status, 'paused');
  assert.equal(entry.waitingOn, 'owner');
  assert.match(entry.reason, /read\/write access/);
  assert.equal(f.local, 0);
  // The pump goes on to later work: a pending decision review on another ticket starts.
  const other = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Another ticket',
    requirements: 'r',
    acceptance: 'a',
    phases: ['Build'],
    provider: 'codex'
  });
  await f.post(`/api/tickets/${other.id}/notes`, { text: 'Please reconsider the approach.' });
  await until(() => f.app.store.all('runs').some(run => run.type === 'decision' && run.ticketId === other.id));
});

test('AU-19: an isolated L4 evidence mission collects later attachments and leaves the worker paused', async t => {
  const f = await fixture(t, {
    isolation: 'ticket',
    attachments: [...Array.from({ length: 9 }, (_, i) => i + '.json'), 'preview.png']
  });
  const { store } = f.app;
  await f.post('/api/queue/settings', { paused: true });
  const project = store.put('projects', { ...f.project, autonomy: 'L4' });
  const copy = await createWorkspace({
    folder: f.root,
    dataDir: f.root + '-data',
    projectId: project.id,
    ticketId: f.ticket.id
  });
  const ticket = store.put('tickets', {
    ...f.ticket,
    status: 'ready',
    workCopy: { ...copy, status: 'active', folder: f.root },
    executionBlocker: {
      ...blocker,
      reason: 'Missing preview.png',
      revision: f.ticket.revision,
      phaseId: f.ticket.phases[0].id,
      runId: 'synthetic'
    }
  });
  const job = store.put('queue', {
    ...(await f.post('/api/queue', { ticketId: ticket.id, mode: 'continue' })),
    status: 'paused',
    reason: 'Previous mission ended',
    autopilotPaused: true
  });
  await f.post('/api/queue/settings', { paused: false });
  const route = '/api/projects/' + project.id + '/autopilot';
  const readiness = await (await fetch(f.base + route)).json();
  assert.equal(readiness.rows[0].evidenceOnly, true);
  assert.match(String(missionForm(project, { autopilot: [] }, readiness)), /Local check only/);
  const scope = { plan: readiness.plan, evidenceTicketId: ticket.id, queueVersion: job.updatedAt };
  await assert.rejects(f.post(route, { action: 'start', ...scope, queueVersion: 'old' }), /readiness/);
  const mission = await f.post(route, { action: 'start', maxMinutes: 5, maxTokens: 1000, ...scope });
  assert.deepEqual(mission.ticketIds, [ticket.id]);
  await until(() => store.get('local_settings', 'autopilot:' + project.id).status !== 'running');
  const end = store.get('local_settings', 'autopilot:' + project.id);
  assert.equal(end.status, 'finished', end.stopReason);
  const runs = store.all('runs');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].type, 'verification');
  assert.ok(runs[0].artifacts.some(a => a.filename === 'native-preview.png'));
  assert.equal(f.calls, 0);
  assert.equal(f.local, 1);
  assert.deepEqual(store.get('queue', job.id), job);
  const after = store.get('tickets', ticket.id);
  assert.equal(after.status, 'ready');
  assert.equal(after.executionBlocker, undefined);
  assert.deepEqual(after.phases, ticket.phases);
});

test('AU-19: evidence is constrained to approved capabilities, requested files and build', () => {
  const project = {
    path: '/a',
    folderAccess: { mode: 'read-write', path: '/a' },
    testProfile: { enabled: true, native: {}, sources: ['a'] }
  };
  const request = { ...blocker, reason: 'Signed build 44 lacks preview.png' };
  assert.match(nativeObstacle(project, { executionBlocker: request }), /signing/);
  assert.match(
    nativeObstacle(project, { executionBlocker: { ...request, nextAction: 'cross-build verification' } }),
    /beyond/
  );
  const native = { kind: 'native-smoke', passed: true, nativeBuild: '45' };
  const evidence = { report: { checks: [native, { kind: 'code-signing', passed: true }] }, artifacts: [] };
  assert.match(evidenceGap(request, evidence), /Expected build/);
  native.nativeBuild = '44';
  assert.match(evidenceGap(request, evidence), /preview.png/);
});

test('AU-24 scoped L4 preflights unsupported requests, parks local mismatches, preserves holds and archives the prior mission', async t => {
  const f = await fixture(t, { isolation: 'ticket', attachments: ['proof.png'] });
  const { store } = f.app;
  await f.post('/api/queue/settings', { paused: true });
  const project = store.put('projects', { ...f.project, autonomy: 'L4' });
  const route = '/api/projects/' + project.id + '/autopilot',
    key = 'autopilot:' + project.id;
  const entries = [];
  for (const [index, reason] of [
    'Need build 57',
    'Record control-click across builds 17 and 18',
    'Save proof.png',
    'Unrelated'
  ].entries()) {
    const item =
      index === 0
        ? f.ticket
        : await f.post('/api/tickets', {
            projectId: project.id,
            title: 'Fixture ' + index,
            requirements: 'r',
            acceptance: 'a',
            phases: ['Build'],
            provider: 'codex'
          });
    const copy = await createWorkspace({
      folder: f.root,
      dataDir: f.root + '-data',
      projectId: project.id,
      ticketId: item.id
    });
    const ticket = store.put('tickets', {
      ...item,
      status: 'ready',
      workCopy: { ...copy, status: 'active', folder: f.root },
      executionBlocker: {
        ...blocker,
        reason,
        revision: item.revision,
        phaseId: item.phases[0].id,
        runId: 'synthetic-' + index
      }
    });
    entries.push(
      store.put('queue', {
        ...(await f.post('/api/queue', { ticketId: ticket.id, mode: 'continue' })),
        status: 'paused',
        manualPause: true,
        reason: 'Paused by you.',
        waitingOn: 'owner'
      })
    );
  }
  store.put('local_settings', {
    id: key,
    projectId: project.id,
    level: 'L4',
    runId: 'previous',
    ticketIds: [f.ticket.id],
    startedAt: new Date().toISOString(),
    stoppedAt: new Date().toISOString(),
    status: 'stopped',
    stopKind: 'stopped',
    stopReason: 'Earlier check'
  });
  await f.post('/api/queue/settings', { paused: false });
  const readiness = await (await fetch(f.base + route)).json();
  assert.ok(readiness.rows.every(r => r.status === 'held'));
  assert.match(String(missionForm(project, { autopilot: [] }, readiness)), /Resume hold/);
  const selection = entries
    .slice(0, 3)
    .map((j, i) => ({ ticketId: j.ticketId, queueVersion: j.updatedAt, resumeHeld: i !== 1 }));
  const start = selection =>
    f.post(route, { action: 'start', plan: readiness.plan, selection, maxMinutes: 2, maxTokens: 100000 });
  for (const bad of [
    [],
    [selection[0], selection[0]],
    [{ ...selection[0], queueVersion: 'old' }],
    [{ ...selection[0], resumeHeld: false }]
  ])
    await assert.rejects(start(bad));
  const mission = await start(selection);
  assert.equal(mission.history[0].reason, 'Earlier check');
  assert.equal(mission.preflightHolds[0].ticketId, entries[1].ticketId);
  assert.equal(mission.ticketIds.length, 3);
  await until(() => store.get('local_settings', key).status !== 'running');
  const end = store.get('local_settings', key);
  assert.equal(end.stopKind, 'waiting', end.stopReason);
  assert.equal(store.get('queue', entries[0].id).waitingOn, 'failure');
  assert.deepEqual(store.get('queue', entries[1].id), entries[1]);
  assert.deepEqual(store.get('queue', entries[3].id), entries[3]);
  const run = store.all('runs').find(r => r.ticketId === entries[2].ticketId && r.type === 'execute');
  assert.ok(
    run?.context.peytonChecks.attachments.some(a => a.filename === 'native-proof.png'),
    end.stopReason
  );
  assert.equal(run.context.ticketScreenshots.at(-1).filename, 'native-proof.png');
});

test('AU-26 the group route rechecks every target before saving answers and one review per ticket', async t => {
  const f = await fixture(t),
    { store } = f.app;
  const second = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Other',
    requirements: 'r',
    acceptance: 'a',
    phases: ['Build'],
    provider: 'codex'
  });
  for (const item of [f.ticket, second])
    store.put('tickets', {
      ...item,
      status: 'ready',
      condition: 'needs_input',
      questions: [{ id: item.id, question: 'Which theme should we use?', answer: '' }]
    });
  const snapshot = async () => (await fetch(f.base + '/api/state')).json();
  const route = '/api/projects/' + f.project.id + '/decision-groups';
  const [g] = (await snapshot()).decisionGroups;
  assert.equal(g.targets.length, 2);
  const changed = store.get('tickets', second.id);
  store.put('tickets', { ...changed, revision: changed.revision + 1 });
  const save = version => f.post(route, { version, answer: 'Dark', remember: true });
  await assert.rejects(save(g.version), /changed/);
  assert.equal(store.get('tickets', f.ticket.id).questions[0].answer, '');
  assert.equal((await save((await snapshot()).decisionGroups[0].version)).count, 2);
  for (const item of [f.ticket, second]) {
    const saved = store.get('tickets', item.id);
    assert.equal(saved.questions[0].answer, 'Dark');
    assert.equal(saved.decisionReviews.length, 1);
  }
  const [pref] = (await snapshot()).questionDefaults;
  await f.post(route, { action: 'forget', key: pref.key, sourceId: pref.sourceId });
  assert.equal((await snapshot()).questionDefaults.length, 0);
});

test('AU-25 explicitly selected repair requires current evidence and consumes the repair allowance once', async t => {
  const { createHash, randomUUID } = await import('node:crypto');
  const { ticketView } = await import('../lib/ticket-folder.mjs');
  const f = await fixture(t, { isolation: 'ticket' }),
    { store } = f.app;
  await f.post('/api/queue/settings', { paused: true });
  const project = store.put('projects', { ...f.project, autonomy: 'L4' });
  const item = f.ticket,
    phaseId = item.phases[0].id,
    runId = randomUUID(),
    failedId = randomUUID();
  const copy = await createWorkspace({
    folder: f.root,
    dataDir: f.root + '-data',
    projectId: project.id,
    ticketId: item.id
  });
  const ticket = store.put('tickets', {
    ...item,
    status: 'ready',
    condition: 'blocked',
    workCopy: { ...copy, status: 'active', folder: f.root },
    executionBlocker: { ...blocker, reason: 'Verify build 57', revision: item.revision, phaseId, runId }
  });
  const job = store.put('queue', {
    ...(await f.post('/api/queue', { ticketId: item.id, mode: 'continue' })),
    status: 'paused',
    reason: 'Inspect previous failure',
    waitingOn: 'failure',
    activeRunId: failedId
  });
  const metadata = {
    projectId: project.id,
    ticketId: item.id,
    phaseId,
    queueId: job.id,
    revision: item.revision,
    context: { project: ticketView(project, ticket), ticket }
  };
  const digest = value => createHash('sha256').update(value).digest('hex');
  const content = '// synthetic production source',
    fingerprint = { sha256: digest(JSON.stringify([['App.swift', digest(content)]])) };
  store.put('runs', {
    ...metadata,
    id: runId,
    type: 'execute',
    status: 'succeeded',
    allowEdits: true,
    result: { outcome: 'blocked' },
    claimCheck: { passed: true },
    testIntegrity: { passed: true },
    startedAt: '2026-01-01T10:00:00Z'
  });
  const name = 'title-in-frame';
  store.put('runs', {
    ...metadata,
    id: failedId,
    type: 'verification',
    status: 'failed',
    failureKind: 'native_assertion',
    startedAt: '2026-01-01T10:02:00Z',
    recoveryOf: runId,
    report: {
      passed: false,
      source: fingerprint,
      targets: fingerprint,
      checks: [
        { kind: 'worker-build', runId, passed: true },
        {
          kind: 'native-smoke',
          passed: false,
          error: 'Native smoke failed: the app reported: ' + name,
          nativeBuild: '57',
          assertionReport: true,
          exitCode: 1,
          details: [{ name, passed: false }]
        }
      ]
    }
  });
  await f.post('/api/queue/settings', { paused: false });
  const route = '/api/projects/' + project.id + '/autopilot';
  const { rows, plan } = await (await fetch(f.base + route)).json();
  const [row] = rows;
  assert.ok(row.replan?.key, row.reason);
  const start = replanKey =>
    f.post(route, {
      action: 'start',
      plan,
      maxMinutes: 2,
      maxTokens: 100000,
      selection: [{ ticketId: ticket.id, resumeHeld: true, queueVersion: row.queueVersion, replanKey }]
    });
  await assert.rejects(start('stale'), /changed/);
  const file = join(copy.path, 'App.swift');
  await writeFile(file, '// changed');
  await assert.rejects(start(row.replan.key), /changed/);
  assert.equal(store.get('tickets', ticket.id).executionBlocker.runId, runId);
  await writeFile(file, content);
  const mission = await start(row.replan.key);
  assert.equal(mission.repairs.length, 1);
  assert.equal(mission.replans[0].sourceRunId, failedId);
  assert.equal(store.get('tickets', ticket.id).replans.length, 1);
  await until(() => f.calls > 0);
  assert.match(f.prompts[0], /title-in-frame/);
  await until(() => store.get('local_settings', 'autopilot:' + project.id).status !== 'running');
  assert.equal(store.get('local_settings', 'autopilot:' + project.id).repairs.length, 1);
});

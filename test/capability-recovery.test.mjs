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
        await writeFile(
          join(output, 'report.json'),
          JSON.stringify({
            format: 'peyton-native-smoke',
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

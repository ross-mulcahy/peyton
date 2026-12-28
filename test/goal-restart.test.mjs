import test from 'node:test';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { releaseHash, frameLimit } from '../lib/goal-worker.mjs';
import { readReceipt } from '../lib/goal-worker-receipt.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile, readFile } from 'node:fs/promises';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createStore } from '../lib/store.mjs';
import { createQueue } from '../lib/queue.mjs';
import { createAutopilot } from '../lib/autopilot.mjs';
import { startGoal, goalRequest, importGoal } from '../lib/goal-delivery.mjs';
import { createApp } from '../server.mjs';

async function fixture(t, boundary = 'review') {
  const pair = boundary === 'pair';
  const recovery = boundary === 'recovery';
  let attempts = 0;
  let holdPair = pair;
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-restart-');
  const calls = [];
  let app;
  const launch = () =>
    createApp({
      dataDir: join(dir, 'data'),
      goalRoot: join(dir, 'goals'),
      checkCodex: async () => ({ available: true }),
      getModels: async () => [],
      connectionOptions: { env: {} },
      verificationOptions: {
        commandImpl: async (argv, { root }) => {
          if (recovery && attempts < 3) return { passed: false, exitCode: 1, log: 'AssertionError', error: 'Failed' };
          const both =
            pair &&
            (await readFile(join(root, 'README.md'), 'utf8').then(
              () => true,
              () => false
            ));
          const cover =
            recovery &&
            (await readFile(join(root, 'boundary.test.js'), 'utf8').then(
              () => true,
              () => false
            ));
          const n = both || cover ? 2 : 1;
          return {
            passed: true,
            exitCode: 0,
            log: `# tests ${n}\n# suites 0\n# pass ${n}\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.5\n`,
            error: ''
          };
        }
      },
      workers: {
        codex: async ({ run, directory, onEvent }) => {
          calls.push(run.type);
          if (holdPair && run.type === 'review') {
            await t.waitFor(() => assert.equal(calls.filter(c => c === 'review').length, 2), { timeout: 10000 });
            app.store.put('local_settings', { id: 'queue', paused: true });
          }
          if (run.type === boundary || (recovery && run.type === 'review' && run.context.ticket.goalPreparation))
            app.store.put('local_settings', { id: 'queue', paused: true });
          onEvent({ type: 'usage', usage: { input_tokens: 100, output_tokens: 50 }, text: 'synthetic usage' });
          if (run.type === 'review')
            return {
              summary: 'Reviewed',
              verdict: 'approve',
              findings: [],
              criteria: run.context.ticket.acceptance
                .split('\n')
                .map((_, i) => ({ id: 'AC' + (i + 1), status: 'met', evidence: 'app.js:1, app.test.js:1' }))
            };
          const files = run.context.ticket.goalPreparation
            ? { 'boundary.test.js': "require('node:test')('boundary',()=>require('node:assert').equal(2+0,2));" }
            : run.context.ticket.title === 'Add'
              ? {
                  'app.js': recovery ? 'console.log(' + ++attempts + ' - 1);' : 'console.log(2);',
                  'app.test.js': "require('node:test')('two',()=>require('node:assert').equal(1+1,2));"
                }
              : run.context.ticket.title === 'Other'
                ? {
                    'other.js': 'module.exports = 2;',
                    'other.test.js':
                      "require('node:test')('other',()=>require('node:assert').equal(require('./other.js'),2));"
                  }
                : { 'README.md': 'Run node app.js' };
          for (const [path, content] of Object.entries(files)) await writeFile(join(directory, path), content);
          onEvent({
            type: 'file_change',
            status: 'completed',
            changes: Object.keys(files).map(path => ({ path, kind: 'add' })),
            text: 'Wrote product files'
          });
          return {
            outcome: 'completed',
            summary: 'Implemented.',
            deliverables: [],
            questions: [],
            blocker: null,
            permissionRequest: null,
            evidence: { criteria: [], filesChanged: Object.keys(files), commandsRun: [] }
          };
        }
      }
    });

  // Import through Peyton’s real planning transaction with dispatch disabled.
  // Stop the first host before the first queue callback so there is no race.
  const store = createStore(join(dir, 'data'));
  const queue = createQueue({ store, canRun: () => false });
  const autopilot = createAutopilot({ store, queue, notify: () => {} });
  const planner = {
    store,
    queue,
    autopilot,
    goalRoot: join(dir, 'goals'),
    hasActive: () => false,
    allowedProviders: () => ['codex'],
    projectPath: path => path,
    notifyUpdate: note => assert.fail(note.message),
    startRun: async input => {
      calls.push('scope');
      const result = {
        summary: 'Plan',
        tickets: (pair || recovery ? ['Add', 'Other', 'Describe'] : ['Add', 'Describe']).map((title, i) => ({
          ...(recovery ? { dependsOn: i ? [i] : [] } : {}),
          ...(pair && title !== 'Describe'
            ? { concurrent: { paths: title === 'Add' ? ['app.js', 'app.test.js'] : ['other.js', 'other.test.js'] } }
            : {}),
          title,
          requirements: 'Implement ' + title,
          acceptance: 'AC1: Return two.',
          riskFirst: '',
          phases: ['Build']
        }))
      };

      const startedAt = new Date().toISOString();
      const plan = store.put('runs', {
        ...input,
        id: 'plan',
        type: 'scope',
        context: { project: store.get('projects', input.projectId) },
        startedAt,
        endedAt: startedAt,
        goal: input[goalRequest],
        status: 'succeeded',
        usage: { inputTokens: 100, outputTokens: 50 },
        result
      });
      importGoal(planner, plan);
      return plan;
    },
    close: async () => {
      queue.close();
      await autopilot.close();
      store.close();
    }
  };
  app = planner;
  cleanup.defer(() => app?.close());
  const { projectId } = await startGoal(planner, {
    workspace: 'personal',
    goal: 'Print two.',
    maxMinutes: 10,
    maxTokens: recovery ? 1000000 : 4000
  });
  const state = () => app.store.get('local_settings', 'autopilot:' + projectId);
  const jobs = () => app.store.where('queue', 'projectId', projectId);
  const diagnostic = () =>
    JSON.stringify([
      state()?.stopReason,
      jobs().map(j => [j.status, j.reason]),
      app.store.where('runs', 'projectId', projectId).map(r => [r.type, r.status, r.error, r.goalError])
    ]);

  const restart = async (crash = '') => {
    await app.close();
    if (crash) execFileSync(process.execPath, ['test/fixtures/goal-restart-crash.mjs', dir, crash], { timeout: 25000 });
    app = launch();
    // Trigger the normal change feed without opening a listening socket.
    app.store.put('local_settings', { id: 'fixture' });
  };
  if (boundary === 'review' || pair || recovery) {
    await restart();
    await t.waitFor(
      () => assert.equal(jobs().filter(j => j.status === 'completed').length, pair || recovery ? 2 : 1, diagnostic()),
      { timeout: 20000 }
    );
    app.store.put('local_settings', { id: 'queue', paused: false });
    holdPair = false;
    boundary = '';
  }
  const saved = state();
  const settle = () => t.waitFor(() => assert.ok(state().status !== 'running', diagnostic()), { timeout: 20000 });
  return {
    state,
    saved,
    calls,
    jobs,
    projectId,
    dir,
    current: () => app.store,
    store: app.store,
    stop: () => autopilot.stop(projectId),
    restart,
    settle,
    diagnostic
  };
}

for (const stage of ['review', 'scope'])
  test('resumes once at the ' + stage + ' boundary without replay or renewing the budget', async t => {
    const f = await fixture(t, stage);
    await f.restart();
    await f.settle();
    const current = f.state();
    assert.equal(current.status, 'finished', f.diagnostic());
    assert.equal(current.runId, f.saved.runId);
    assert.equal(current.startedAt, f.saved.startedAt);
    assert.deepEqual(current.budget, f.saved.budget);
    assert.deepEqual(current.limits, f.saved.limits);
    assert.equal(current.report.tokens, 750);
    assert.equal(current.restart.completed, stage === 'review' ? 1 : 0);
    assert.deepEqual(f.calls, ['scope', 'execute', 'review', 'execute', 'review']);
    assert.equal(await readFile(join(current.delivery.path, 'README.md'), 'utf8'), 'Run node app.js');
  });

for (const reason of [
  'owner stop',
  'queue pause',
  'ticket pause',
  'cancelled job',
  'deleted ticket',
  'restored plan',
  'usage missing',
  'spent cap',
  'provider revoked',
  'time expired',
  'same boundary',
  'active edit',
  'pending verification',
  'changed project',
  'packaging'
])
  test('startup cannot spend another turn after ' + reason, async t => {
    const f = await fixture(t, 'scope');
    const { store, saved, projectId } = f;
    const job = f.jobs()[0];
    const ticket = store.get('tickets', job.ticketId);
    const plan = store.get('runs', saved.goalRunId);
    switch (reason) {
      case 'owner stop':
        f.stop();
        break;
      case 'queue pause':
        store.put('local_settings', { id: 'queue', paused: true });
        break;
      case 'ticket pause':
        store.put('queue', { ...job, status: 'paused', manualPause: true });
        break;
      case 'cancelled job':
        store.put('queue', { ...job, status: 'cancelled' });
        break;
      case 'deleted ticket':
        store.put('tickets', { ...ticket, deletedAt: new Date().toISOString() });
        break;
      case 'restored plan':
        store.put('runs', { ...plan, restoredAt: new Date().toISOString() });
        break;
      case 'usage missing':
        store.put('runs', { ...plan, usage: null });
        break;
      case 'spent cap':
        store.put('runs', { ...plan, usage: { inputTokens: saved.limits.maxTokens, outputTokens: 0 } });
        store.put('local_settings', { ...saved, budget: { ...saved.budget, spent: saved.limits.maxTokens } });
        break;
      case 'provider revoked':
        store.put('workspace_policies', { id: 'personal', providers: [] });
        break;
      case 'time expired': {
        const startedAt = new Date(Date.now() - saved.limits.maxMinutes * 60000).toISOString();
        store.put('runs', { ...plan, startedAt });
        store.put('local_settings', { ...saved, budget: { ...saved.budget, startedAt } });
        break;
      }
      case 'same boundary':
        store.put('local_settings', { ...saved, restart: { completed: 0 } });
        break;
      case 'active edit':
        store.put('runs', {
          id: 'unfinished',
          type: 'execute',
          projectId,
          ticketId: ticket.id,
          status: 'running',
          allowEdits: true,
          missionId: saved.runId,
          startedAt: saved.startedAt
        });
        break;
      case 'pending verification':
        ticket.phases[0].checksPending = { runId: 'old', revision: ticket.revision };
        store.put('tickets', ticket);
        break;
      case 'changed project':
        store.put('projects', { ...store.get('projects', projectId), autonomy: 'L4' });
        break;
      case 'packaging':
        store.put('local_settings', { ...saved, packaging: true });
        break;
    }
    await f.restart();
    if (reason === 'queue pause') {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.jobs()[0].status, 'queued');
    } else {
      await f.settle();
      assert.equal(f.state().status, 'stopped', f.diagnostic());
    }
    assert.deepEqual(f.calls, ['scope']);
    assert.equal(f.state().delivery, null);
  });

test('restart refuses a changed verified working tree before any dependent edit', async t => {
  const f = await fixture(t);
  const first = f.store.get('tickets', f.saved.ticketIds[0]);
  await writeFile(join(first.workCopy.path, 'app.js'), 'unrecorded edit');
  await f.restart();
  await f.settle();
  assert.equal(f.state().status, 'stopped');
  assert.match(f.state().stopReason, /evidence/);
  assert.deepEqual(f.calls, ['scope', 'execute', 'review']);
});

test('restart revalidates both sides of a completed pair and runs only integration', async t => {
  const f = await fixture(t, 'pair');
  await f.restart();
  await f.settle();
  const current = f.state();
  assert.equal(current.status, 'finished', f.diagnostic());
  assert.equal(current.restart.completed, 2);
  assert.equal(current.delivery.tests.count, 2);
  assert.deepEqual(current.delivery.receipts[2].dependencies, current.ticketIds.slice(0, 2));
  assert.deepEqual(f.calls, ['scope', 'execute', 'execute', 'review', 'review', 'execute', 'review']);
  assert.equal(current.report.tokens, 1050);
});

test('restart resumes after a verified intermediate gate without duplicating repairs or changing the budget', async t => {
  const f = await fixture(t, 'recovery');
  const initial = f.saved;
  const [first, gate, next, last] = initial.ticketIds;
  assert.deepEqual(initial.restructures, [{ original: 2, reason: 'recovery', prepId: gate, integrationId: next }]);
  const executed = f.calls.length;
  await f.restart();
  await f.settle();
  const state = f.state();
  assert.equal(state.status, 'finished', f.diagnostic());
  assert.equal(state.restart.completed, 2);
  assert.deepEqual(state.restructures, initial.restructures);
  assert.deepEqual(
    state.delivery.receipts.map(r => r.dependencies),
    [[], [first], [gate], [next]]
  );
  assert.equal(state.delivery.receipts.at(-1).ticketId, last);
  assert.deepEqual(state.budget, initial.budget);
  assert.deepEqual(state.limits, initial.limits);
  assert.deepEqual(f.calls.slice(executed), ['execute', 'review', 'execute', 'review']);
});

for (const phase of ['usage', 'before', 'expired', 'contradiction'])
  test('a hard coordinator exit while returning a completed reply, ' + phase, async t => {
    const f = await fixture(t, 'scope');
    for (const [name, value] of Object.entries({
      HOME: f.dir,
      TMPDIR: f.dir,
      PEYTON_GOAL_WORKERS: 'synthetic',
      PEYTON_ELASTIC: '0'
    })) {
      const old = process.env[name];
      t.after(() => {
        if (old === undefined) delete process.env[name];
        else process.env[name] = old;
      });
      process.env[name] = value;
    }
    const original = childProcess.spawn;
    let lookups = 0;
    const mocked = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
      if (cmd !== '/usr/bin/ssh') return original(cmd, args, opts);
      lookups++;
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => {} });
      child.stdin = new Writable({
        write(bytes, _, done) {
          const job = JSON.parse(bytes);
          assert.deepEqual(Object.keys(job), ['recover']);
          readReceipt(job.recover, releaseHash(), frameLimit).then(payload => {
            if (phase !== 'expired')
              child.stdout.write(
                (phase === 'contradiction' ? payload.replace('synthetic usage', 'changed usage') : payload) + '\n'
              );
            child.emit('close', phase === 'expired' ? 1 : 0);
          });
          done();
        }
      });
      setImmediate(() => child.stdout.write(JSON.stringify({ ready: releaseHash(), receipts: true }) + '\n'));
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    });
    await f.restart(phase);
    await f.settle();
    const current = f.state();
    assert.equal(lookups, 1, f.diagnostic());
    if (phase === 'expired' || phase === 'contradiction') {
      assert.equal(current.status, 'stopped');
      assert.deepEqual(f.calls, ['scope']);
      return;
    }
    assert.equal(current.status, 'finished', f.diagnostic());
    assert.equal(current.report.tokens, 750);
    assert.equal(current.restart.recoveredReplies, 1);
    assert.deepEqual(f.calls, ['scope', 'review', 'execute', 'review']);
    const run = f.current().get('runs', current.delivery.receipts[0].buildRunId);
    assert.equal(run.privateImport.recovered, true);
    assert.equal(run.privateImport.hash, run.goalChange.after);
    assert.ok(run.artifacts.length);
    assert.equal(run.events.filter(e => e.type === 'usage').length, 1);
    assert.equal(run.events.filter(e => e.type === 'file_change').length, 1);
  });

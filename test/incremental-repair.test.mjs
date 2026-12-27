import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createApp } from '../server.mjs';
import { qaHash } from '../lib/qa-plan.mjs';
import { incrementalPlan } from '../lib/incremental-plan.mjs';
import { turnAllowance, retryBudgetHold, missionTokens } from '../lib/mission-budget.mjs';

const limits = { maxTokens: 500000, ticketTokens: 500000, localWorkers: true, subscriptionOnly: true, maxMinutes: 20 };
function fixture() {
  const ticket = {
    id: 'a',
    projectId: 'p',
    revision: 2,
    condition: 'checks_failed',
    status: 'ready',
    workCopy: { status: 'active', path: '/copy' },
    phases: [{ id: 'build', name: 'Build' }],
    questions: [],
    recoveryGroup: { seed: 'fixed', protectedCases: ['existing'] },
    qaDefect: { caseIds: ['cart', 'payment'] }
  };
  const common = {
    projectId: 'p',
    ticketId: 'a',
    revision: 2,
    phaseId: 'build',
    startedAt: '2026-01-02',
    context: { project: { path: '/copy' }, ticket: {} }
  };
  const edit = {
    ...common,
    id: 'one',
    type: 'execute',
    status: 'cancelled',
    allowEdits: true,
    sourceCheckpoint: { sha: 'first', changed: true },
    usage: { inputTokens: 345000, cachedInputTokens: 310000, outputTokens: 1308 }
  };
  const qa = {
    kind: 'independent-qa',
    passed: false,
    cases: ['cart', 'existing'],
    replay: {
      seed: 'fixed',
      observations: ['cart', 'existing', 'payment'].map(id => ({
        id,
        states: Array(3).fill(id === 'payment' ? 'failed' : 'passed')
      }))
    }
  };
  const check = {
    ...common,
    id: 'two',
    type: 'verification',
    provider: 'local',
    status: 'failed',
    postBuild: { buildRunId: 'one', checkpoint: { sha: 'first' } },
    report: {
      passed: false,
      source: { sha256: 'source' },
      targets: { sha256: 'targets' },
      managedSource: 'snapshot',
      checks: [{ kind: 'test', passed: true }, qa]
    }
  };
  const mission = {
    projectId: 'p',
    ticketIds: ['a'],
    level: 'L4',
    status: 'running',
    startedAt: '2026-01-01',
    offlineRecovery: true,
    limits
  };
  return { mission, ticket, edit, check, qa, runs: [edit, check] };
}

test('retries charge cached input and preserve review funds without pricing one proven gap as an entire build', () => {
  const { mission, ticket, runs } = fixture();
  assert.equal(missionTokens(mission, runs), 346308);
  assert.equal(turnAllowance(mission, runs, ticket.id, true, true), 92216);
  assert.equal(retryBudgetHold(mission, runs, ticket, 'build', 'execute'), '');
  assert.match(retryBudgetHold({ ...mission, offlineRecovery: false }, runs, ticket, 'build', 'execute'), /346,308/);
  assert.equal(turnAllowance(mission, [], ticket.id, true, true), 300000);
  assert.equal(
    turnAllowance(
      mission,
      [{ projectId: 'p', status: 'succeeded', type: 'review', usage: { inputTokens: 210000 } }],
      ticket.id,
      true,
      true
    ),
    290000
  );
  assert.match(
    retryBudgetHold({ ...mission, limits: { ...limits, ticketTokens: 400000 } }, runs, ticket, 'build', 'execute'),
    /allowance/
  );
});

test('incremental dispatch fails closed on unstable, stale, repeated or regressing results', () => {
  for (const patch of [
    ({ qa }) => (qa.replay.observations[2].states[2] = 'passed'),
    ({ qa }) => qa.cases.splice(1, 1),
    ({ qa }) => (qa.replay.seed = 'other'),
    ({ edit }) => (edit.incremental = { remaining: ['payment'] }),
    ({ edit }) => (edit.sourceCheckpoint.changed = false),
    ({ edit }) => (edit.testIntegrity = { passed: false }),
    ({ ticket }) => ticket.questions.push({ question: 'Confirm?' }),
    ({ check }) => (check.report.checks[0].passed = false),
    ({ check }) => (check.revision = 1),
    ({ check }) => (check.context.project.path = '/moved'),
    ({ runs }) => runs.push({ ...runs[0], id: 'intervening' })
  ]) {
    const f = fixture();
    patch(f);
    assert.equal(incrementalPlan(f.ticket, 'build', f.runs), undefined);
    assert.match(retryBudgetHold(f.mission, f.runs, f.ticket, 'build', 'execute'), /Repair held/);
  }
});

for (const scenario of ['partial', 'interrupted', 'review', 'ordinary', 'steps', 'adaptive']) {
  const adaptive = scenario === 'adaptive',
    steps = adaptive || scenario === 'steps',
    ordinary = steps || scenario === 'ordinary',
    interrupted = scenario === 'interrupted',
    requested = scenario === 'review';
  test(
    adaptive
      ? 'adaptive correction preserves the new regression and reaches full independent review'
      : steps
        ? 'resume an unchanged budget hold, redirect repeated exploration once and account for both sessions'
        : ordinary
          ? 'ordinary isolated L4 ticket uses local checks without authenticated access'
          : 'incremental checkout and full review after ' +
            (requested ? 'a review rejection' : interrupted ? 'an interrupted mission' : 'a partial fix'),
    { skip: process.platform !== 'darwin' },
    async t => {
      const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-incremental-');
      const root = join(dir, 'shop');
      await mkdir(root);
      await writeFile(join(root, 'shop.py'), 'cart = False\npayment = False\n');
      await writeFile(
        join(root, 'qa_probe.py'),
        `import sys,os,json
sys.path.insert(0,os.getcwd())
import shop
cases={c['id']:c['input'] for c in json.load(sys.stdin)}
x=cases['cart']
print(json.dumps({'cart':{'totalCents':x['quantity']*x['priceCents']-x['discountCents']+x['taxCents'] if shop.cart else 0},'payment':{'attempts':1 if shop.payment else 2},'recovery':{'draft':cases['recovery']['draft'] if getattr(shop,'kept',False) else -1}}))
`
      );
      const calls = [];
      const app = createApp({
        dataDir: join(dir, 'data'),
        connectionOptions: { env: {} },
        getModels: async () => [],
        checkCodex: async () => ({ available: true }),
        workers: {
          codex: async ({ run, directory, prompt, onEvent, shouldRedirect, signal }) => {
            calls.push({ type: run.type, prompt, incremental: run.incremental, patchOnly: run.patchOnly });
            if (steps && !adaptive && calls.length === 5) {
              assert.equal(run.unit.id, 'AC3');
              onEvent({
                type: 'usage',
                usage: { input_tokens: 139000, cached_input_tokens: 77000, output_tokens: 1000 },
                limitReached: true
              });
              assert.ok(signal.aborted);
              throw Error('Run cancelled.');
            }
            if (steps && !adaptive && calls.length <= 2) {
              for (let i = 0; i < calls.length; i++)
                onEvent({
                  type: 'command_execution',
                  itemId: String(i),
                  text: "sed -n '1,150p' shop.py",
                  status: 'completed',
                  exitCode: 0
                });
              if (calls.length === 2) assert.ok(shouldRedirect());
              onEvent({
                type: 'usage',
                usage: { input_tokens: 10000, cached_input_tokens: 8100, output_tokens: 500 },
                limitReached: calls.length === 1,
                redirect: calls.length === 2
              });
              assert.ok(signal.aborted);
              throw Error('Run cancelled.');
            }
            onEvent({
              type: 'usage',
              usage: adaptive
                ? {
                    input_tokens: calls.length === 1 ? 127000 : 15000,
                    cached_input_tokens: calls.length === 1 ? 100000 : 0,
                    output_tokens: 319
                  }
                : { input_tokens: calls.length === 1 ? (requested ? 100000 : 346000) : 1000, output_tokens: 308 },
              text: 'synthetic usage'
            });
            if (requested && calls.length === 3)
              return {
                verdict: 'changes_requested',
                summary: 'Fix draft retention',
                criteria: [{ id: 'AC1', status: 'not_met', evidence: 'Draft disappears' }],
                findings: [
                  {
                    severity: 'blocker',
                    file: 'shop.py',
                    line: 1,
                    breaks: 'AC1',
                    issue: 'Recover from invalid input loses draft',
                    fix: 'Preserve draft after validation'
                  }
                ]
              };
            if (run.type === 'review')
              return {
                verdict: 'approve',
                summary: 'Confirmed both fixes',
                criteria: (adaptive
                  ? ['AC1', 'AC2', 'AC3', 'AC4', 'AC5', 'AC6']
                  : steps
                    ? ['AC1', 'AC2', 'AC3']
                    : ['AC1']
                ).map(id => ({
                  id,
                  status: 'met',
                  evidence: 'Regression'
                })),
                findings: []
              };
            if (steps && run.unit) {
              const index = run.unit.index;
              if (!adaptive || calls.length !== 2)
                await writeFile(
                  join(directory, 'test_step' + index + '.py'),
                  adaptive && calls.length === 3
                    ? 'from shop import step\ndef test_example(): assert isinstance(step, int)\n'
                    : 'def test_example(): assert ' + index + ' >= 0\n'
                );
              if (!adaptive && index === 1) {
                onEvent({ type: 'file_change', changes: [{ path: 'test_step1.py' }], status: 'completed' });
                for (const itemId of ['a', 'b'])
                  onEvent({
                    type: 'command_execution',
                    itemId,
                    status: 'completed',
                    text: "sed -n '1,150p' shop.py",
                    exitCode: 0
                  });
                assert.ok(shouldRedirect());
                onEvent({ type: 'usage', usage: { input_tokens: 1000, output_tokens: 308 }, redirect: true });
                assert.ok(signal.aborted);
                throw Error('Run cancelled.');
              }
            }
            if (run.allowEdits && !(adaptive && calls.length === 3))
              await writeFile(
                join(directory, 'shop.py'),
                adaptive
                  ? 'cart = True\npayment = True\nstep = ' + calls.length + '\n'
                  : !ordinary && calls.length === 1
                    ? 'cart = True\npayment = False\n'
                    : 'cart = True\npayment = True\n' + (calls.length === 4 ? 'kept = True\n' : '')
              );
            if (interrupted && calls.length === 1) {
              onEvent({ type: 'file_change', changes: [{ path: 'shop.py' }], status: 'completed' });
              onEvent({
                type: 'usage',
                usage: { input_tokens: 346000, output_tokens: 308 },
                limitReached: true,
                text: 'synthetic usage'
              });
            }
            return {
              outcome: 'completed',
              summary: 'Changed checkout behaviour',
              questions: [],
              deliverables: [],
              permissionRequest: null,
              blocker: null
            };
          }
        },
        verificationOptions: {
          commandImpl: async () =>
            adaptive && calls.length === 2
              ? {
                  passed: false,
                  exitCode: 1,
                  log: 'ERROR: test_example (Totals)\n  File "/tmp/test_step0.py", line 1\nTypeError: wrong shape\nRan 72 tests in 0.1s\nFAILED (errors=1)\n',
                  error: 'Exited with code 1'
                }
              : adaptive && calls.length === 1
                ? {
                    passed: false,
                    exitCode: 1,
                    log: 'FAIL: test_total (Totals)\nAssertionError: total\nRan 72 tests in 0.1s\nFAILED (failures=1)\n',
                    error: 'Exited with code 1'
                  }
                : {
                    passed: true,
                    exitCode: 0,
                    log: adaptive
                      ? 'Ran ' + (70 + calls.length) + ' tests in 0.1s'
                      : steps
                        ? 'Ran ' + calls.length + ' tests in 0.1s'
                        : '1 passed',
                    error: ''
                  }
        }
      });
      cleanup.defer(() => app.close());
      await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
      const url = 'http://127.0.0.1:' + app.server.address().port + '/api/';
      const { csrf } = await (await fetch(url + 'state')).json();
      const post = async (path, body) => {
        const response = await fetch(url + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
          body: JSON.stringify(body)
        });
        const result = await response.json();
        assert.equal(response.status, 200, result.error);
        return result;
      };
      const p = await post('projects', {
        name: 'Storefront',
        workspace: 'personal',
        path: root,
        folderAccess: 'read-write',
        isolation: 'ticket',
        integration: true,
        autonomy: 'L4',
        testProfile: {
          version: 1,
          enabled: true,
          sources: ['shop.py', 'qa_probe.py'],
          targets: ['shop.py'],
          autoVerify: true,
          completePhaseOnPass: false,
          commands: [{ name: 'Tests', kind: 'test', argv: ['test'] }]
        }
      });
      const item = await post('tickets', {
        projectId: p.id,
        title: 'Repair cart and payment',
        requirements: 'Calculate total and deduplicate payments',
        acceptance: adaptive
          ? '1) Correct totals 2) Pay once 3) Keep receipt 4) Store cart 5) Clear cart 6) Refund payment'
          : steps
            ? '1) Correct totals 2) Pay once 3) Keep receipt'
            : 'The independent regression checks must pass on the corrected candidate. Preserve all earlier passing checks. No external actions.',
        phases: ['Build', 'Automated verification'],
        provider: 'codex'
      });
      if (!ordinary)
        app.store.put('tickets', {
          ...app.store.get('tickets', item.id),
          qaDefect: { caseIds: ['cart', 'payment'] },
          recoveryGroup: { seed: qaHash('replay-v1:' + p.id), members: [], protectedCases: [] }
        });
      if (steps && !adaptive)
        app.store.put('runs', {
          id: 'earlier-check',
          type: 'verification',
          status: 'failed',
          revision: item.revision,
          projectId: p.id,
          ticketId: item.id,
          phaseId: item.phases[0].id,
          startedAt: '2026-01-01T00:00:00Z',
          result: { outcome: 'blocked', summary: 'Compiler cache mismatch', deliverables: [], questions: [] }
        });
      if (steps && !adaptive)
        app.store.put('local_settings', {
          id: 'autopilot:' + p.id,
          projectId: p.id,
          status: 'stopped',
          investigation: { runId: 'obsolete', sha: 'obsolete' }
        });
      const route = 'projects/' + p.id + '/autopilot',
        ready = await (await fetch(url + route)).json();
      await post(route, {
        action: 'start',
        offlineRecovery: true,
        plan: ready.plan,
        selection: [{ ticketId: item.id, queueVersion: null }],
        ...limits,
        ...(interrupted ? { maxTokens: 425000 } : {})
      });
      const mission = () => app.store.get('local_settings', 'autopilot:' + p.id);
      const waitForMission = async () => {
        // Cold native checks and repeated repairs can take over 45s on a shared runner.
        for (let i = 0; i < 4000 && mission().status === 'running'; i++) await wait(30);
        assert.notEqual(mission().status, 'running', 'Timed out waiting for the repair mission to settle');
      };
      await waitForMission();
      if (adaptive) {
        const history = app.store.where('runs', 'ticketId', item.id);
        const trace = JSON.stringify([
          mission().stopReason,
          history.map(r => [
            r.type,
            r.status,
            r.unit?.index,
            r.unitProgress?.passed,
            r.error?.slice(0, 120),
            r.report?.checks?.[0]?.failure
          ])
        ]);
        const workers = history.filter(r => r.unit);
        assert.equal(workers[1]?.tokenAllowance, 96000, trace);
        assert.equal(workers[1].unitBudget.borrowed, 63319);
        assert.equal(workers[2]?.unitBudget?.failure.target, 'test-contract', trace);
        assert.equal(workers[2].unitBudget.correctionSpent, 15319);
        assert.match(calls[2].prompt, /runtime error surfaced inside a test/);
        assert.match(calls[2].prompt, /test_total/);
        assert.deepEqual(
          workers.map(r => r.unit.index),
          [0, 0, 0, 1, 2, 3, 4, 5],
          trace
        );
        assert.deepEqual(
          history.filter(r => r.unitProgress).map(r => r.unitProgress.passed.length),
          [1, 2, 3, 4, 5, 6],
          trace
        );
        const review = history.find(r => r.type === 'review');
        assert.equal(review?.reviewOf?.buildRunIds.length, 8, trace);
        assert.equal(review?.review?.verdict, 'approve', trace);
        assert.equal(missionTokens(mission(), history), 127319 + (calls.length - 1) * 15319);
        assert.equal(await readFile(join(root, 'shop.py'), 'utf8'), 'cart = False\npayment = False\n');
        return;
      }
      if (steps) {
        assert.equal(mission().investigation, null);
        const next = await (await fetch(url + route)).json();
        const row = next.rows.find(r => r.ticketId === item.id);
        assert.equal(calls.length, 1, mission().stopReason);
        assert.ok(row.investigation, row.reason + ' ' + mission().stopReason);
        assert.equal(row.status, 'held');
        const selection = [{ ticketId: item.id, queueVersion: row.queueVersion, resumeHeld: true }];
        await assert.rejects(
          post(route, { action: 'start', plan: next.plan, selection, ...limits }),
          /local implementation/
        );
        await post(route, { action: 'start', plan: next.plan, selection, offlineRecovery: true, ...limits });
        await waitForMission();
        const history = app.store.where('runs', 'ticketId', item.id).filter(r => r.id !== 'earlier-check');
        assert.equal(history[0].efficiency.skills[0].id, 'peyton-diagnose');
        const build = history[1];
        assert.equal(
          build.buildSteps?.from,
          history[0].id,
          JSON.stringify(history.map(r => [r.type, r.status, r.error]))
        );
        assert.equal(build.exploration?.remaining, 149500, mission().stopReason);
        assert.equal(build.usage.inputTokens, 11000);
        assert.equal(build.usage.outputTokens, 808);
        assert.match(calls[1].prompt, /one narrow lookup/);
        assert.equal(calls[2].patchOnly, true);
        assert.match(calls[2].prompt, /Patch-only recovery/);
        assert.match(calls[2].prompt, /cart = False/);
        assert.ok(build.exploration.focus.reads.some(r => r.path === 'shop.py'));
        assert.equal(build.exploration.patchOnly, true);
        assert.ok(history.some(r => r.error?.includes('Source exploration stopped') && r.sourceCheckpoint?.changed));
        const trace = JSON.stringify(
          history.map(r => [r.type, r.status, r.unit?.index, r.unitProgress?.passed, r.error?.slice(0, 200)])
        );
        assert.deepEqual(
          history.filter(r => r.unitProgress).map(r => r.unitProgress.passed.length),
          [1, 2, 3],
          trace
        );
        assert.deepEqual(
          history.filter(r => r.unit && r.sourceCheckpoint?.changed).map(r => r.unit.id),
          ['AC1', 'AC2', 'AC3']
        );
        assert.deepEqual(
          history.filter(r => r.type === 'review').map(r => r.reviewOf.buildRunIds.length),
          [3],
          trace
        );
        assert.match(calls[3].prompt, /AC2 of 3/);
        assert.match(calls[4].prompt, /AC3 of 3/);
        assert.equal(calls[5].patchOnly, true);
        const resumed = history.find(r => r.unit?.id === 'AC3');
        assert.equal(resumed.exploration.remaining, 60000);
        assert.equal(resumed.unitBudget.recovered, 40000);
        assert.equal(resumed.usage.inputTokens, 140000);
        assert.match(calls[6].prompt, /AC1, AC2, AC3/);
        assert.equal(mission().report.tokens, 10500 + 140000 + (calls.length - 3) * 1308);
        assert.ok(app.store.get('tickets', item.id).verified, trace);
        assert.equal(app.store.get('tickets', item.id).status, 'review');
        assert.equal(await readFile(join(root, 'shop.py'), 'utf8'), 'cart = False\npayment = False\n');
        return;
      }
      if (interrupted) {
        const next = await (await fetch(url + route)).json(),
          row = next.rows.find(r => r.ticketId === item.id);
        assert.equal(calls.length, 1);
        assert.deepEqual(row.incremental?.remaining, ['payment'], mission().stopReason);
        assert.equal(mission().report.tokens, 346308);
        await post(route, {
          action: 'start',
          offlineRecovery: true,
          plan: next.plan,
          selection: [{ ticketId: item.id, queueVersion: row.queueVersion }],
          ...limits
        });
        await waitForMission();
      }
      const runs = app.store.where('runs', 'ticketId', item.id);
      if (ordinary) {
        assert.deepEqual(
          calls.map(c => c.type),
          ['execute', 'review', 'execute'],
          mission().stopReason
        );
        assert.equal(runs.at(-1).allowEdits, false);
        assert.equal(mission().inboxPolicy, null);
        assert.equal(mission().buildInbox, null);
        assert.deepEqual(mission().inboxChecks, []);
        assert.deepEqual(runs[0].context.project.permissions, []);
        assert.equal(runs[0].context.project.localWorkers, true);
        assert.equal(app.store.get('tickets', item.id).status, 'review');
        assert.equal(await readFile(join(root, 'shop.py'), 'utf8'), 'cart = False\npayment = False\n');
        return;
      }
      assert.deepEqual(
        calls.map(c => c.type),
        requested ? ['execute', 'execute', 'review', 'execute', 'review'] : ['execute', 'execute', 'review'],
        JSON.stringify([mission().stopReason, runs.map(r => [r.status, r.error, r.report?.checks?.at(-1)?.error])])
      );
      assert.deepEqual(calls[1].incremental.remaining, ['payment']);
      assert.match(calls[1].prompt, /Duplicate submission/);
      assert.match(calls[1].prompt, /repairSource/);
      assert.match(calls[1].prompt, /payment = False/);
      assert.match(calls[2].prompt, /\+cart = True/);
      assert.match(calls[2].prompt, /payment = True/);
      assert.deepEqual(runs.at(-1).reviewOf.buildRunIds, [runs[0].id, runs[2].id, ...(requested ? [runs[5].id] : [])]);
      if (requested) {
        assert.equal(app.store.get('local_settings', 'review-regressions:' + p.id).cases[0].caseId, 'recovery');
        assert.deepEqual(calls[3].incremental.bindings, [{ index: 0, caseId: 'recovery' }]);
        assert.match(calls[3].prompt, /Preserve draft/);
        assert.match(calls[3].prompt, /repairSource/);
        assert.deepEqual(
          mission().report.allocations.map(a => a.stage),
          ['build', 'build', 'review', 'correction', 're-review']
        );
      }
      assert.equal(app.store.get('tickets', item.id).status, 'review');
      assert.equal(await readFile(join(root, 'shop.py'), 'utf8'), 'cart = False\npayment = False\n');
    }
  );
}

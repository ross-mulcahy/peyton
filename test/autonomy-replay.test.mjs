import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import {
  carryBudget,
  missionTokens,
  workerAllowance,
  turnAllowance,
  missionBudgetAllows,
  outcomeScope
} from '../lib/mission-budget.mjs';
import { validRequest } from '../lib/host-request.mjs';
import { nativeRequest, evidenceGap } from '../lib/native-recovery.mjs';
import { currentVerification } from '../lib/verification.mjs';
import { completionRecord } from '../lib/completion.mjs';

// The first implementation only handles an explicit closing tag. The
// reviewer probes a different, valid list with an omitted end tag.
const explicit = '<ul><li hidden>preview</li><li>Story</li></ul>';
const omitted = '<ul><li hidden>preview<li>Story</ul>';
const visible = (mode, input) =>
  input
    .replace(mode === 'partial' ? /<li hidden>.*?<\/li>/g : /<li hidden>.*?(?=<li>|<\/li>|<\/ul>)/g, '')
    .replace(/<[^>]*>/g, '');
const limits = { maxMinutes: 5, maxTokens: 500000, ticketTokens: 250000, localWorkers: true, subscriptionOnly: true };
const typed = { operation: 'project_checks', build: null, assertions: ['Regression'], effects: 'isolated_outputs' };
const stopWait = ms => new Promise(r => setTimeout(r, ms));
async function replay(t, scenario) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'autonomy-replay-')));
  const root = join(base, 'source');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(root);
  await writeFile(join(root, 'render.js'), 'original');
  const calls = [],
    checks = [],
    prompts = [];
  const app = createApp({
    dataDir: join(base, 'data'),
    connectionOptions: { env: {} },
    getModels: async () => [],
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async ({ run, directory, prompt, onEvent }) => {
        calls.push(run.type);
        prompts.push(prompt);
        onEvent({ type: 'usage', usage: { input_tokens: 1000, output_tokens: 500 }, text: 'synthetic usage' });
        if (run.type === 'review') {
          const reject = scenario === 'newsletter' && visible(checks.at(-1), omitted) !== 'Story';
          return {
            verdict: reject ? 'changes_requested' : 'approve',
            summary: reject ? 'Optional closing tag hides visible copy' : 'Reviewed exact change',
            criteria: [{ id: 'AC1', status: reject ? 'not_met' : 'met', evidence: 'Regression' }],
            findings: reject
              ? [
                  {
                    severity: 'major',
                    file: 'render.js',
                    line: 1,
                    breaks: 'AC1',
                    issue: 'Visible copy disappears',
                    fix: 'Handle omitted closing tags'
                  }
                ]
              : []
          };
        }
        if (calls.length > 4) throw Error('Unexpected extra worker');
        const blocked = scenario === 'actions';
        await writeFile(
          join(directory, 'render.js'),
          scenario === 'newsletter' && calls.length === 1 ? 'partial' : 'corrected'
        );
        return {
          outcome: blocked ? 'blocked' : 'completed',
          summary: 'Synthetic implementation',
          questions: [],
          deliverables: [],
          permissionRequest: null,
          blocker: blocked
            ? {
                owner: 'peyton',
                kind: 'capability_unavailable',
                reason: 'Host operation pending',
                nextAction: 'Check the artifact',
                request: typed
              }
            : null
        };
      }
    },
    verificationOptions: {
      commandImpl: async (_argv, { root }) => {
        const source = await readFile(join(root, 'render.js'), 'utf8');
        checks.push(source);
        const passed = scenario === 'newsletter' ? visible(source, explicit) === 'Story' : source === 'corrected';
        return { passed, exitCode: passed ? 0 : 1, log: passed ? '1 passed' : '1 failed', error: '' };
      }
    }
  });
  t.after(async () => {
    await app.close();
    await rm(base, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port + '/api/';
  const { csrf } = await (await fetch(url + 'state')).json();
  const post = async (path, body) => {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const value = await response.json();
    assert.equal(response.status, 200, value.error);
    return value;
  };
  const criterion = {
    keychain: 'AC1. Synthetic identity continuity',
    actions: 'AC1. Action remains distinguishable',
    newsletter: 'AC1. Retain visible text'
  }[scenario];
  const project = await post('projects', {
    name: 'Replay',
    workspace: 'personal',
    path: root,
    folderAccess: 'read-write',
    isolation: 'ticket',
    autonomy: 'L4',
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['render.js'],
      targets: ['render.js'],
      autoVerify: true,
      completePhaseOnPass: false,
      commands: [{ name: 'Regression', kind: 'test', argv: ['test'] }],
      acceptanceChecks: [{ criterion, checks: ['Regression'] }]
    }
  });
  const item = await post('tickets', {
    projectId: project.id,
    title: scenario,
    requirements: 'Correct the synthetic example',
    acceptance: criterion,
    phases: ['Build', 'Automated verification'],
    provider: 'codex'
  });
  const route = 'projects/' + project.id + '/autopilot';
  await post(route, { action: 'start', ...limits });
  const mission = () => app.store.get('local_settings', 'autopilot:' + project.id);
  for (let i = 0; i < 1200 && mission().status === 'running'; i++) await stopWait(20);
  const ticket = app.store.get('tickets', item.id),
    runs = app.store.where('runs', 'ticketId', ticket.id);
  assert.equal(
    ticket.status,
    'review',
    JSON.stringify({
      calls,
      checks,
      condition: ticket.condition,
      gaps: ticket.completion?.gaps,
      reason: mission().stopReason,
      errors: runs.map(r => r.error?.slice(0, 200))
    })
  );
  assert.equal(mission().status, 'finished');
  assert.ok(ticket.verified);
  assert.deepEqual(ticket.completion.gaps, []);
  assert.equal(await readFile(join(root, 'render.js'), 'utf8'), 'original');
  return { calls, checks, ticket, runs, project, prompts, app, post, route, mission };
}
test('Replay · Keychain · reviewed build consumes exact mapped host evidence once', async t => {
  const { calls, checks, ticket, runs, app, post, route, mission } = await replay(t, 'keychain');
  assert.deepEqual(calls, ['execute', 'review']);
  assert.deepEqual(checks, ['corrected']);
  const proof = runs.find(r => r.type === 'verification');
  for (const change of [
    { revision: 2 },
    { acceptance: 'AC1. Require owner sign-off' },
    { liveConfirmation: { status: 'pending' } }
  ])
    assert.ok(completionRecord({ ...ticket, ...change }, proof.context.project, runs, proof).gaps.length);
  const missing = structuredClone(runs);
  const stale = missing.find(r => r.id === proof.id);
  stale.report.checks.find(c => c.kind === 'test').tests = { status: 'unknown' };
  const held = completionRecord(
    { ...ticket, recoveryReceipt: { revision: ticket.revision, runId: 'other' } },
    proof.context.project,
    missing,
    stale
  );
  assert.ok(held.historicalObservation);
  assert.equal(held.criteria[0].state, 'unverified');
  // Simulate reopening an older database with checks and review but no materialized record.
  const restored = structuredClone(ticket);
  delete restored.verified;
  delete restored.completion;
  restored.phases.at(-1).status = 'pending';
  restored.status = 'ready';
  app.store.put('tickets', restored);
  await post(route, { action: 'start', ...limits });
  for (let i = 0; i < 200 && mission().status === 'running'; i++) await stopWait(20);
  assert.equal(app.store.get('tickets', ticket.id).verified?.reviewRunId, ticket.verified.reviewRunId);
  assert.deepEqual(calls, ['execute', 'review']);
  assert.deepEqual(checks, ['corrected']);
  await writeFile(join(ticket.workCopy.path, 'render.js'), 'different');
  assert.equal(await currentVerification(proof.context.project, ticket, ticket.phases.at(-1), runs), null);
});
test('Replay · email actions · blocked edit goes directly to host and independent review', async t => {
  const { calls, runs } = await replay(t, 'actions');
  assert.deepEqual(calls, ['execute', 'review']);
  const check = runs.find(r => r.type === 'verification');
  assert.equal(check.recoveryOf, runs[0].id);
  assert.equal(check.hostResult.state, 'passed');
  assert.deepEqual(check.hostResult.satisfied, ['Regression']);
});
test('Replay · newsletter · review rejection focuses the repair and retests the changed source', async t => {
  const { calls, checks, prompts } = await replay(t, 'newsletter');
  assert.deepEqual(calls, ['execute', 'review', 'execute', 'review']);
  assert.deepEqual(checks, ['partial', 'corrected']);
  assert.deepEqual(
    checks.map(mode => visible(mode, omitted)),
    ['previewStory', 'Story']
  );
  assert.match(prompts[2], /Handle omitted closing tags/);
});
test('Capability requests reject authority, commands and unmet assertions regardless of phrasing', () => {
  for (const bad of [
    { effects: 'network' },
    { operation: 'shell' },
    { command: 'echo' },
    { build: '4' },
    { assertions: [''] }
  ])
    assert.equal(validRequest({ ...typed, ...bad }), false);
  const a = { request: typed, reason: 'build 12' },
    b = { request: typed, reason: 'unrelated' };
  assert.deepEqual(nativeRequest(a), nativeRequest(b));
  assert.match(
    evidenceGap(a, { report: { passed: true, checks: [{ kind: 'test', name: 'other', passed: true }] } }),
    /Regression/
  );
});
test('Continuation retains original usage, time and ticket balances even for a smaller selection', () => {
  const project = { autonomy: 'L4', path: '/isolated' },
    start = Date.parse('2026-01-01T00:00:00Z');
  const prior = {
    runId: 'one',
    scope: outcomeScope(project),
    level: 'L4',
    status: 'stopped',
    startedAt: new Date(start).toISOString(),
    limits,
    ticketIds: ['a', 'b']
  };
  const runs = ['a', 'b'].map((ticketId, i) => ({
    id: 'run-' + ticketId,
    ticketId,
    startedAt: prior.startedAt,
    usage: { inputTokens: 110000 + i * 30000 }
  }));
  const budget = carryBudget(prior, 'one', project, ['a'], runs, limits, start + 500);
  const next = {
    ...prior,
    runId: 'two',
    status: 'running',
    ticketIds: ['a'],
    startedAt: new Date(start + 1000).toISOString(),
    budget
  };
  assert.equal(missionTokens(next, runs), 250000);
  assert.equal(workerAllowance(next, runs, 'a'), 140000);
  assert.equal(turnAllowance(next, runs, 'a', true), 84000);
  runs[0].usage.outputTokens = 10000;
  runs[1].usage.outputTokens = 5000;
  assert.equal(missionTokens(next, runs), 265000);
  assert.equal(workerAllowance(next, runs, 'a'), 130000);
  const third = carryBudget({ ...next, status: 'stopped' }, 'two', project, ['a'], runs, limits, start + 1250);
  assert.equal(missionTokens({ ...next, budget: third }, runs), 265000);
  assert.equal(missionBudgetAllows(next, runs, start + 300000), false);
  assert.throws(() => carryBudget(prior, 'one', project, ['c'], runs, limits, start + 500));
  assert.throws(() => carryBudget(prior, 'one', project, ['a'], runs, { ...limits, localWorkers: false }, start + 500));
});

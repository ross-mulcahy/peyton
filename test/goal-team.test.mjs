import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createApp } from '../server.mjs';
import { usageReport } from '../lib/ai-usage.mjs';
import { runTokens } from '../lib/mission-budget.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const exec = promisify(execFile);
const library = 'web/math.mjs';
const sum = 'export const sum = (a, b) => a + b;\n';
const moduleFiles = {
  [library]: sum,
  'math.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { sum } from './web/math.mjs';
test('adds signed numbers', () => assert.equal(sum(-1, 3), 2));`
};
const entry = {
  'README.md': 'Run node app.mjs to print 5.',
  'app.mjs': "import { sum } from './web/math.mjs'; console.log(sum(2, 3));"
};
const parallel = {
  paths: Object.keys(moduleFiles),
  task: 'Export sum(a, b) from web/math.mjs and test signed addition.'
};

async function fixture(t, options = {}) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-team-');
  const calls = [],
    checks = [],
    workers = [];
  const gates = { primary: Promise.withResolvers(), module: Promise.withResolvers() };
  const app = createApp({
    dataDir: join(dir, 'data'),
    goalRoot: join(dir, 'goals'),
    checkCodex: async () => ({ available: true }),
    getModels: async () => [],
    connectionOptions: { env: {} },
    verificationOptions: {
      commandImpl: async (argv, { root }) => {
        checks.push(root);
        const result = await exec(argv[0], argv.slice(1), { cwd: root, env: { PATH: process.env.PATH } }).then(
          ({ stdout }) => ({ passed: true, exitCode: 0, log: stdout, error: '' }),
          error => ({ passed: false, exitCode: error.code, log: error.stdout, error: 'Regression failed' })
        );
        if (options.stale && checks.length === 1) await writeFile(join(root, library), '// stale candidate');
        return result;
      }
    },
    workers: {
      codex: async ({ run, onEvent, directory, signal }) => {
        const role = run.parallelModule === true ? 'module' : run.type === 'execute' ? 'primary' : run.type;
        calls.push(role);
        if (options.noUsage !== role)
          onEvent({
            type: 'usage',
            text: 'Synthetic usage',
            usage:
              role === 'module' ? { input_tokens: 300, output_tokens: 70 } : { input_tokens: 100, output_tokens: 50 }
          });
        if (role === 'scope')
          return {
            summary: 'Plan',
            tickets: [
              {
                title: 'Add numbers',
                requirements: 'Add two numbers, exercise signed addition in a unit test and document the CLI.',
                acceptance: 'AC1: Running node app.mjs prints 5.',
                riskFirst: '',
                phases: ['Build'],
                parallel: options.noSplit ? null : parallel
              }
            ]
          };
        if (role === 'review')
          return {
            verdict: 'approve',
            summary: 'Reviewed the combined implementation.',
            findings: [],
            criteria: run.context.ticket.acceptance.split('\n').map((_, i) => ({
              id: 'AC' + (i + 1),
              status: 'met',
              evidence: 'app.mjs:1 and math.test.mjs:4'
            }))
          };

        const worker = { role, directory, run, signal, allowance: run.tokenAllowance };
        workers.push(worker);
        if (options.hold) await gates[role].promise;
        if (role === 'module') {
          if (options.malformed) return { files: [{ path: library, content: '// incomplete proposal' }] };
          const files = { ...moduleFiles };
          if (options.regression) files[library] = sum.replace('a + b', 'a - b');
          worker.returned = true;
          return { files: Object.entries(files).map(([path, content]) => ({ path, content })) };
        }
        signal.throwIfAborted();
        const fallback = options.malformed && calls.filter(r => r === 'primary').length === 2;
        if (fallback) worker.priorFiles = await readdir(directory);
        const repair = checks.length > 0;
        const files = fallback
          ? moduleFiles
          : repair
            ? { [library]: 'export function sum(a, b) { return a + b; }\n' }
            : options.serial
              ? { ...moduleFiles, ...entry }
              : entry;
        for (const [path, content] of Object.entries(files)) {
          await mkdir(dirname(join(directory, path)), { recursive: true });
          await writeFile(join(directory, path), content);
        }
        onEvent({
          type: 'file_change',
          status: 'completed',
          text: 'Primary edits',
          changes: Object.keys(files).map(path => ({ path, kind: repair ? 'update' : 'add' }))
        });
        return {
          outcome: 'completed',
          summary: 'Implemented the CLI.',
          deliverables: [],
          questions: [],
          blocker: null,
          permissionRequest: null,
          evidence: { criteria: [], filesChanged: Object.keys(files), commandsRun: [] }
        };
      }
    }
  });
  const release = () => {
    gates.primary.resolve();
    gates.module.resolve();
  };
  cleanup.defer(() => app.close());
  cleanup.defer(release);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const { csrf } = await (await fetch(url + '/api/state')).json();
  async function post(path, body) {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  }
  const { projectId } = await post('/api/goals', {
    workspace: 'personal',
    goal: 'A Node.js CLI that adds 2 and 3.',
    maxTokens: options.maxTokens
  });
  const state = () => app.store.all('local_settings').find(r => r.id === 'autopilot:' + projectId);
  const runs = () => app.store.all('runs');
  async function until(done) {
    for (let i = 0; i < 750; i++) {
      if (done()) return;
      if (runs()[0]?.goalError || (state()?.status === 'stopped' && !runs().some(r => r.status === 'running'))) break;
      await delay(20);
    }
    assert.fail(
      JSON.stringify({
        calls,
        reason: state()?.stopReason,
        runs: runs().map(r => [r.type, r.status, r.goalError ?? r.error])
      })
    );
  }
  const stop = () => post('/api/projects/' + projectId + '/autopilot', { action: 'stop' });
  const deliver = async () => {
    await until(() => state()?.delivery);
    return state().delivery;
  };
  return { calls, checks, workers, gates, release, state, runs, until, stop, deliver };
}

test('the module and builder overlap, then one checked and reviewed product ships with both costs', async t => {
  const f = await fixture(t, { hold: true });
  await f.until(() => f.workers.length === 2);
  const primary = f.workers.find(w => w.role === 'primary');
  const peer = f.workers.find(w => w.role === 'module');
  assert.equal(primary.run.allowEdits, true);
  assert.equal(peer.run.allowEdits, false);
  assert.equal(peer.run.benchmarkTextOnly, true);
  assert.equal(primary.run.provider, peer.run.provider);
  assert.notEqual(primary.directory, peer.directory);
  assert.deepEqual(await readdir(peer.directory), []);
  f.gates.module.resolve();
  await f.until(() => peer.returned);
  assert.deepEqual(f.checks, []);
  assert.ok(!(await readdir(primary.directory)).includes('math.test.mjs'));
  f.gates.primary.resolve();
  const delivery = await f.deliver();
  assert.equal(delivery.tests.count, 1);
  assert.equal((await exec(process.execPath, ['app.mjs'], { cwd: delivery.path })).stdout, '5\n');
  for (const [path, content] of Object.entries(moduleFiles))
    assert.equal(await readFile(join(delivery.path, path), 'utf8'), content);
  assert.equal(f.checks.length, 2);
  assert.equal(new Set([...f.checks, primary.directory, peer.directory, delivery.path]).size, 5);
  const builds = f.runs().filter(r => r.type === 'execute');
  assert.equal(builds.length, 1);
  assert.equal(builds[0].parallel.status, 'integrated');
  assert.equal(builds[0].parallel.complete, true);
  assert.equal(builds[0].parallel.primaryUsage.inputTokens, 100);
  assert.equal(builds[0].parallel.usage.inputTokens, 300);
  assert.equal(primary.allowance + peer.allowance, f.state().limits.maxTokens - 150);
  assert.equal(runTokens(builds[0]), 520);
  assert.equal(f.state().report.tokens, 820);
  assert.deepEqual(
    f
      .runs()
      .find(r => r.type === 'review')
      .reviewOf.files.toSorted(),
    [...Object.keys(entry), ...parallel.paths].sort()
  );
});

test('an incomplete module gets one ordinary correction under the remaining budget', async t => {
  const f = await fixture(t, { malformed: true });
  const delivery = await f.deliver();
  assert.equal(delivery.tests.count, 1);
  assert.deepEqual(f.calls.toSorted(), ['module', 'primary', 'primary', 'review', 'scope']);
  const builds = f.runs().filter(r => r.type === 'execute');
  assert.equal(builds.length, 1);
  assert.equal(builds[0].parallel.status, 'fallback');
  assert.ok(builds[0].outputRetry);
  const correction = f.workers.at(-1);
  assert.equal(correction.role, 'primary');
  assert.equal(correction.allowance, f.state().limits.maxTokens - 150 - 520);
  assert.equal(correction.priorFiles.includes('web'), false);
  assert.ok(correction.priorFiles.includes('app.mjs'));
  assert.equal(runTokens(builds[0]), 670);
  const { total } = usageReport({ runs: builds, tickets: [] });
  assert.equal(total.aiCalls, 3);
  assert.equal(total.subscriptionCalls, 3);
  assert.equal(total.inputTokens + total.outputTokens, 670);
  assert.equal(f.state().report.tokens, 970);
  assert.equal(await readFile(join(delivery.path, library), 'utf8'), sum);
});

for (const options of [{ noSplit: true }, { maxTokens: 1000000 }])
  test('the original worker completes the entire ticket without a split ' + JSON.stringify(options), async t => {
    const f = await fixture(t, { ...options, serial: true });
    const delivery = await f.deliver();
    assert.deepEqual(f.calls, ['scope', 'primary', 'review']);
    assert.equal(delivery.tests.count, 1);
    assert.equal(f.state().report.tokens, 450);
  });

for (const noUsage of ['primary', 'module'])
  test('missing ' + noUsage + ' usage prevents delivery and further provider calls', async t => {
    const f = await fixture(t, { noUsage });
    await f.until(() => f.state()?.status === 'stopped');
    assert.equal(f.state().delivery, null);
    assert.deepEqual(f.calls.toSorted(), ['module', 'primary', 'scope']);
    assert.match([f.state().stopReason, ...f.runs().map(r => r.error)].join(' '), /usage|accounting/i);
  });

test('stopping an overlapping ticket cancels both workers and prevents a late module merge', async t => {
  const f = await fixture(t, { hold: true });
  await f.until(() => f.workers.length === 2);
  await f.stop();
  assert.ok(f.workers.every(w => w.signal.aborted));
  f.release();
  await f.until(() => f.runs().every(r => r.status !== 'running'));
  assert.equal(f.state().status, 'stopped');
  assert.equal(f.state().delivery, null);
  assert.deepEqual(f.checks, []);
  const primary = f.workers.find(w => w.role === 'primary');
  assert.ok(!(await readdir(primary.directory)).includes('math.test.mjs'));
});

for (const issue of ['regression', 'stale'])
  test('an integrated ' + issue + ' requires serial repair and fresh checks before review', async t => {
    const f = await fixture(t, { [issue]: true });
    const delivery = await f.deliver();
    assert.equal(delivery.tests.count, 1);
    assert.deepEqual(f.calls.toSorted(), ['module', 'primary', 'primary', 'review', 'scope']);
    assert.deepEqual(
      f
        .runs()
        .filter(r => r.type === 'verification')
        .map(r => r.status),
      ['failed', 'succeeded']
    );
    assert.equal(f.checks.length, 3);
    assert.equal((await exec(process.execPath, ['app.mjs'], { cwd: delivery.path })).stdout, '5\n');
  });

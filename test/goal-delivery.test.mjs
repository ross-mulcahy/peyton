import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath, readFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';

const exec = promisify(execFile);
const request = { workspace: 'personal', goal: 'Provide a function returning two with a working example.' };
async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-goal-')));
  const calls = [];
  let checks = 0;
  const app = createApp({
    dataDir: join(root, 'data'),
    goalRoot: join(root, 'builds'),
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    getModels: async () => [],
    verificationOptions: options.native
      ? {}
      : {
          commandImpl: async (argv, { root }) => {
            checks++;
            if (options.failedCheck === checks)
              return { passed: false, exitCode: 1, log: 'Synthetic failure', error: 'Failed' };
            const { stdout, failed } = await exec(argv[0], argv.slice(1), {
              cwd: root,
              env: { PATH: process.env.PATH }
            }).then(
              ({ stdout }) => ({ stdout, failed: false }),
              error => ({ stdout: error.stdout, failed: true })
            );
            if (failed) return { passed: false, exitCode: 1, log: stdout, error: 'Product regression failed' };
            return { passed: true, exitCode: 0, log: stdout, error: '' };
          }
        },
    workers: {
      codex: async ({ run, directory, onEvent }) => {
        calls.push(run.type);
        if (run.type !== options.noUsage)
          onEvent({ type: 'usage', usage: { input_tokens: 100, output_tokens: 50 }, text: 'synthetic usage' });
        if (run.type === 'scope' && options.scope) await options.scope();
        if (run.type === 'scope')
          return {
            summary: 'Plan',
            tickets: (run.context.project.previousProjectId ? ['Update'] : ['Function', 'Example']).map((title, i) => ({
              title,
              requirements: 'Implement ' + title,
              acceptance: options.empty && i ? '' : 'AC1: ' + title + ' returns two.',
              riskFirst: '',
              phases: ['Build']
            }))
          };
        if (run.type === 'review')
          return {
            summary: 'Matches product',
            verdict: 'approve',
            findings: [],
            criteria: run.context.ticket.acceptance
              .split('\n')
              .map((_, i) => ({ id: 'AC' + (i + 1), status: 'met', evidence: 'app.js:1, app.test.js:1' }))
          };
        assert.equal(run.type, 'execute');
        if (options.run) await options.run();
        const files =
          run.context.ticket.title === 'Function'
            ? {
                'app.js': 'module.exports = () => 2;',
                'app.test.js': "require('node:test')('two',()=>require('node:assert').equal(require('./app.js')(),2));"
              }
            : { 'README.md': 'Run node example.js', 'example.js': "console.log(require('./app.js')());" };
        if (run.context.ticket.title === 'Update') {
          assert.equal(await readFile(join(directory, 'README.md'), 'utf8'), 'Run node example.js');
          files['README.md'] = 'Run node example.js to print two.';
          files['example.js'] = '// Print two.\n' + files['example.js'];
        }
        if (options.regress && run.context.ticket.title === 'Example')
          files['app.js'] = checks === 1 ? 'module.exports = () => 3;' : 'module.exports = () => 2;';
        if (options.failedCheck === 1 && checks === 1) files['app.js'] += '\n';
        if (options.shell && run.context.ticket.title === 'Function')
          await writeFile(join(directory, 'extra.js'), 'module.exports = true;');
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
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const { csrf } = await (await fetch(url + '/api/state')).json();
  async function api(method, path, body) {
    const res = await fetch(url + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const value = await res.json();
    if (!res.ok) throw Error(JSON.stringify(value));
    return value;
  }
  const status = id => app.store.all('local_settings').find(r => r.id === 'autopilot:' + id);
  const post = input => api('POST', '/api/goals', { ...request, ...input });
  async function settled(projectId) {
    for (let i = 0; i < 500; i++) {
      const state = status(projectId);
      const plan = app.store.where('runs', 'projectId', projectId)[0];
      if (state?.delivery) return state.delivery;
      if (plan?.goalError || (plan?.status !== 'running' && !plan?.imported) || (state && state.status !== 'running'))
        break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const m = status(projectId);
    assert.fail(
      JSON.stringify({
        mission: [m?.status, m?.stopReason, m?.waiting, m?.ticketIds],
        queue: app.store.all('queue').map(q => [q.status, q.reason]),
        runs: app.store.all('runs').map(r => [r.type, r.status, r.error, r.goalError, r.report?.checks])
      }).slice(-2000)
    );
  }
  return { app, api, post, calls, settled, root, status };
}
test('one goal builds, checks, reviews and delivers cumulative work without accepting tickets', async t => {
  const f = await fixture(t, { native: process.platform === 'darwin' });
  const { projectId } = await f.post();
  const delivery = await f.settled(projectId);
  assert.equal(delivery.receipts.length, 2);
  assert.deepEqual(f.calls, ['scope', 'execute', 'review', 'execute', 'review']);
  assert.equal((await exec(process.execPath, ['example.js'], { cwd: delivery.path })).stdout, '2\n');
  assert.equal(delivery.tests.count, 1);
  assert.deepEqual((await readdir(delivery.path)).sort(), ['README.md', 'app.js', 'app.test.js', 'example.js']);
});
async function until(predicate) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Goal did not settle.');
}
test('repair runs automatically, feedback forks a checked delivery, tampering prevents reuse', async t => {
  const f = await fixture(t, { failedCheck: 1 });
  const { projectId } = await f.post();
  const first = await f.settled(projectId);
  assert.deepEqual(f.calls, ['scope', 'execute', 'execute', 'review', 'execute', 'review']);
  const update = { previousProjectId: projectId, goal: 'Document the example output.' };
  const second = await f.settled((await f.post(update)).projectId);
  assert.notEqual(first.path, second.path);
  assert.equal(await readFile(join(first.path, 'README.md'), 'utf8'), 'Run node example.js');
  assert.match(await readFile(join(second.path, 'README.md'), 'utf8'), /print two/);
  await writeFile(join(first.path, 'app.js'), 'changed');
  await assert.rejects(f.post(update), /has changed/);
});
for (const options of [{ empty: true }, { noUsage: 'scope' }])
  test('no partial import for invalid plans or missing usage ' + JSON.stringify(options), async t => {
    const f = await fixture(t, options);
    const { runId } = await f.post();
    await until(() => f.app.store.get('runs', runId).goalError);
    assert.equal(f.app.store.all('tickets').length, 0);
    assert.equal(f.app.store.all('queue').length, 0);
    assert.deepEqual(f.calls, ['scope']);
  });
test('failed clean-room check can never publish a candidate', async t => {
  const f = await fixture(t, { failedCheck: 3 });
  const { projectId } = await f.post();
  await until(() => f.status(projectId)?.stopReason);
  assert.match(f.status(projectId).stopReason, /clean build/);
  assert.equal(f.status(projectId).delivery, null);
  assert.ok(!(await readdir(join(f.root, 'builds', projectId))).includes('Build'));
});
test('a pause during planning is honoured, and invalid budgets never start a worker', async t => {
  let resume;
  const pending = new Promise(resolve => {
    resume = resolve;
  });
  const f = await fixture(t, { scope: () => pending });
  await assert.rejects(f.post({ maxTokens: 0 }), /tokens/);
  assert.equal(f.app.store.all('projects').length, 0);
  const { runId } = await f.post();
  await f.api('POST', '/api/queue/settings', { paused: true });
  resume();
  await until(() => f.app.store.get('runs', runId).goalError);
  assert.equal(f.app.store.all('tickets').length, 0);
  await assert.rejects(f.api('POST', '/api/runs/' + runId + '/import', { tickets: [] }), /Managed build plans/);
});
test('unreported worker usage stops the mission before another subscription turn', async t => {
  const f = await fixture(t, { noUsage: 'execute' });
  const { projectId } = await f.post();
  await until(() => f.status(projectId)?.status === 'stopped');
  assert.equal(f.status(projectId).delivery, null);
  assert.deepEqual(f.calls, ['scope', 'execute']);
});
test('Home keeps delivery feedback separate from intermediate ticket approval', async () => {
  const { createGoalBuild } = await import('../public/goal-build.js');
  const project = { id: 'p', workspace: 'personal', name: '<sample>', brief: '<script>', goalProject: true };
  const state = { data: { projects: [project], tickets: [] }, workspace: 'personal' };
  let sent,
    dialog,
    closed = false;
  const ui = createGoalBuild({
    state,
    api: async (path, input) => {
      sent = { path, input };
    },
    refresh: async () => {},
    notify: () => {},
    openDialog: (kind, key, title, markup) => {
      state.dialog = { kind, key };
      dialog = markup;
    },
    modal: {
      close() {
        closed = true;
      }
    }
  });
  const view = String(
    ui.view(
      [{ project, total: 2, verified: 2, mission: { delivery: { files: 3, tests: { count: 5 }, path: '/Build' } } }],
      []
    )
  );
  assert.match(view, /Give feedback/);
  assert.match(view, /Show in Finder/);
  assert.doesNotMatch(view, /Review deliverables|<script>|<sample>/);
  await ui.handle('goal-build', 'p');
  assert.match(dialog, /What should change/);
  await ui.submit(
    { id: 'goal-build-form' },
    { goal: 'Add help', maxTokens: '10000', maxMinutes: '20' },
    { ...state.dialog }
  );
  assert.deepEqual(sent, {
    path: '/api/goals',
    input: { workspace: 'personal', goal: 'Add help', maxTokens: 10000, maxMinutes: 20, previousProjectId: 'p' }
  });
  assert.ok(closed);
});

test('cross-ticket regression fails the inherited test and is fixed before delivery', async t => {
  const f = await fixture(t, { regress: true });
  const { projectId } = await f.post();
  const delivery = await f.settled(projectId);
  assert.deepEqual(f.calls, ['scope', 'execute', 'review', 'execute', 'execute', 'review']);
  assert.equal((await exec(process.execPath, ['example.js'], { cwd: delivery.path })).stdout, '2\n');
  const failure = f.app.store.all('runs').find(r => r.type === 'verification' && r.status === 'failed');
  assert.match(failure.error, /Product regression failed/);
  assert.equal(f.app.store.all('notifications').filter(n => n.ticketId).length, 0);
});

test('the independent reviewer receives new files even without a tool event or Git repository', async t => {
  const f = await fixture(t, { shell: true });
  const { projectId } = await f.post();
  await f.settled(projectId);
  const review = f.app.store.all('runs').find(r => r.type === 'review');
  assert.ok(review.reviewOf.files.includes('extra.js'));
});

test('stopping an executing goal cancels continuation and leaves no delivery', async t => {
  let resume;
  const pending = new Promise(resolve => {
    resume = resolve;
  });
  const f = await fixture(t, { run: () => pending });
  const { projectId } = await f.post();
  await until(() => f.calls.includes('execute'));
  try {
    await f.api('POST', '/api/projects/' + projectId + '/autopilot', { action: 'stop' });
  } finally {
    resume();
  }
  await until(() => f.app.store.all('runs').every(r => r.status !== 'running'));
  assert.equal(f.status(projectId).status, 'stopped');
  assert.equal(f.status(projectId).delivery, null);
  assert.deepEqual(f.calls, ['scope', 'execute']);
});

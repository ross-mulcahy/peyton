import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm, realpath, readFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import os, { tmpdir } from 'node:os';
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
          browserImpl: options.browserImpl,
          commandImpl: async (argv, { root }) => {
            checks++;
            if (options.checkResponses?.[checks - 1]) return options.checkResponses[checks - 1];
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
      codex: async ({ run, directory, onEvent, onRemote, onImported, prompt, signal }) => {
        calls.push(run.type);
        if (run.type !== options.noUsage && !(options.skipRetryUsage && calls.length === 2))
          onEvent({ type: 'usage', usage: { input_tokens: 100, output_tokens: 50 }, text: 'synthetic usage' });
        if (run.type === 'scope' && options.scope) await options.scope();
        if (run.type === 'scope')
          return {
            summary: 'Plan',
            tickets: (
              options.titles ?? (run.context.project.previousProjectId ? ['Update'] : ['Function', 'Example'])
            ).map((title, i) => ({
              title,
              ...(options.dependencies ? { dependsOn: options.dependencies[i], parallel: null } : {}),
              ...(options.assigned?.[title] ? { concurrent: { paths: options.assigned[title] } } : {}),
              requirements: 'Implement ' + title,
              acceptance:
                (options.empty || (options.correct && calls.length === 1)) && i
                  ? ''
                  : (options.acceptanceByTicket?.[i] ?? options.acceptance ?? 'AC1: ' + title + ' returns two.'),
              riskFirst: '',
              phases: ['Build']
            }))
          };
        if (run.type === 'review') {
          options.onReview?.(prompt);
          if (options.rejection && calls.filter(c => c === 'review').length === 1) return options.rejection;
          if (options.reconsider && (options.reconsider === 'always' || calls.filter(c => c === 'review').length === 1))
            return {
              verdict: 'changes_requested',
              summary: 'Check this proof.',
              findings: [
                {
                  severity: 'blocker',
                  breaks: 'AC1',
                  file: 'app.test.js',
                  line: 1,
                  issue: 'Missing assertion.',
                  fix: 'Show that the exact result is checked.'
                }
              ],
              criteria: [{ id: 'AC1', status: 'not_met', evidence: 'Missing assertion.' }]
            };
        }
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
        options.onExecute?.(prompt);
        if (options.run) await options.run(signal);
        if ((options.reconsider && calls.includes('review')) || (options.noEdit && checks === 2)) {
          if (options.reconsider) assert.match(prompt, /reviewer cannot see your reply/);
          return {
            outcome: 'completed',
            summary: 'Untrusted builder explanation',
            deliverables: [],
            questions: [],
            blocker: null,
            permissionRequest: null,
            evidence: { criteria: [], filesChanged: [], commandsRun: [] }
          };
        }
        const commandsRun = [];
        if (options.mismatch && run.context.ticket.title === 'Function') {
          const correction = prompt.includes('CORRECTION (one retry)');
          const command = correction ? 'node --test' : 'node --test --different';
          if (!correction || options.mismatch !== 'omit') commandsRun.push({ command, exitCode: 0 });
          if (!correction || options.mismatch !== 'reuse')
            onEvent({
              type: 'command_execution',
              text: correction && options.mismatch === 'echo' ? 'echo node --test' : 'node --test',
              exitCode: correction && options.mismatch === 'wrong' ? 1 : 0,
              status: 'completed',
              itemId: String(calls.length)
            });
        }
        const files = options.files
          ? await options.files(run.context.ticket, directory, checks, onRemote)
          : run.context.ticket.goalPreparation
            ? {
                'boundary.test.js':
                  "require('node:test')('boundary',()=>require('node:assert').equal(require('./app.js')(null),2));"
              }
            : run.context.ticket.title === 'Function'
              ? {
                  'app.js': 'module.exports = () => 2;',
                  'app.test.js':
                    "require('node:test')('two',()=>require('node:assert').equal(require('./app.js')(),2));"
                }
              : { 'README.md': 'Run node example.js', 'example.js': "console.log(require('./app.js')());" };
        if (options.reconsider) files['README.md'] = 'Run node --test';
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
        if (options.imported && onImported) {
          const { packTree } = await import('../lib/goal-worker-tree.mjs');
          onImported({ worker: 2, recovered: true, hash: (await packTree(directory)).hash });
        }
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
          evidence: { criteria: [], filesChanged: Object.keys(files), commandsRun }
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
    for (let i = 0; i < (options.titles ? 6000 : 500); i++) {
      const state = status(projectId);
      const plan = app.store.where('runs', 'projectId', projectId)[0];
      // Delivery is recorded before deployment releases the workspace.
      // A successor must wait for this project's final check to finish.
      if (state?.delivery) {
        if (!(await api('GET', '/api/desktop/status')).maintenance) return state.delivery;
      } else if (
        plan?.goalError ||
        (plan?.status !== 'running' && !plan?.imported) ||
        (state && state.status !== 'running')
      )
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
  const saved = f.status(projectId);
  const [first, last] = saved.ticketIds;
  assert.deepEqual(saved.roadmap.milestones, [{ checkpoint: last, epics: [[first]] }]);
  const mission = (await f.api('GET', '/api/state')).autopilot.find(item => item.projectId === projectId);
  assert.deepEqual(mission.roadmap, saved.roadmap);
  assert.deepEqual(mission.progress.milestones, [{ verified: 2, total: 2 }]);
  assert.deepEqual(mission.progress.criticalPath, []);
  assert.deepEqual(f.calls, ['scope', 'execute', 'review', 'execute', 'review']);
  assert.equal((await exec(process.execPath, ['example.js'], { cwd: delivery.path })).stdout, '2\n');
  assert.equal(delivery.tests.count, 1);
  assert.deepEqual((await readdir(delivery.path)).sort(), ['README.md', 'app.js', 'app.test.js', 'example.js']);
});
test('a transient host spawn error retries one check on the same isolated copy without a second coding turn', async t => {
  const f = await fixture(t, {
    checkResponses: [{ passed: false, exitCode: null, log: '', error: 'spawn failed', spawnFailure: 'EAGAIN' }]
  });
  const { projectId } = await f.post();
  const delivery = await f.settled(projectId);
  const checks = f.app.store.get('runs', delivery.receipts[0].checksRunId).report.checks;
  assert.equal(checks[0].launchRetry, 'EAGAIN');
  assert.equal(checks[0].passed, true);
  assert.deepEqual(f.calls, ['scope', 'execute', 'review', 'execute', 'review']);
});
for (const expand of [true, false])
  test(
    'the last repair receives a new diagnostic strategy on repeated goal failures ' +
      (expand ? 'within the usual budget' : 'when the budget cannot fund another ticket'),
    async t => {
      const prompts = [];
      const failure = { passed: false, exitCode: 1, log: 'AssertionError', error: 'Failed' };
      const f = await fixture(t, {
        failedCheck: 1,
        checkResponses: [failure, failure],
        onExecute: prompt => prompts.push(prompt)
      });
      // The original repairs fit. Even a small usage charge leaves less than
      // the two 100k shares required for an extra gate and final integration.
      const { projectId } = await f.post(expand ? {} : { maxTokens: 200000 });
      await f.settled(projectId);
      assert.deepEqual(f.calls, [
        'scope',
        'execute',
        'execute',
        'execute',
        'review',
        ...(expand ? ['execute', 'review'] : []),
        'execute',
        'review'
      ]);
      assert.doesNotMatch(prompts[0], /GOAL REPAIR/);
      assert.match(prompts[1], /Isolate the first failed case/);
      assert.match(prompts[2], /Test a different root cause/);
      for (const prompt of prompts.slice(3)) assert.doesNotMatch(prompt, /GOAL REPAIR/);
      const mission = (await f.api('GET', '/api/state')).autopilot.find(m => m.projectId === projectId);
      assert.deepEqual(
        mission.progress.replans.map(step => [step.trigger, step.stage]),
        [
          ['checks', 'superseded'],
          ['checks', 'verified']
        ]
      );
      assert.equal(mission.progress.contained, false);
      if (expand) assert.equal(mission.restructures[0].reason, 'recovery');
      else assert.equal(mission.restructures, undefined);
      for (const step of mission.progress.replans) {
        const run = f.app.store.get('runs', step.runId);
        assert.equal(step.id, mission.ticketIds[0]);
        assert.equal(run.status, 'failed');
        assert.equal(run.type, 'verification');
      }
    }
  );
async function until(predicate, attempts = 500) {
  for (let i = 0; i < attempts; i++) {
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
    await until(() => {
      const plan = f.app.store.get('runs', runId);
      return plan.goalError || plan.status === 'failed';
    });
    assert.equal(f.app.store.all('tickets').length, 0);
    assert.equal(f.app.store.all('queue').length, 0);
    assert.deepEqual(f.calls, options.empty ? ['scope', 'scope'] : ['scope']);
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
  assert.doesNotMatch(view, /Preview app/);
  const web = { ...project, goalWeb: true };
  const delivery = { files: 3, tests: { count: 5 }, path: '/Build', viewports: ['desktop', 'mobile'] };
  const preview = String(ui.view([{ project: web, mission: { delivery } }], []));
  assert.match(preview, /Preview app/);
  assert.match(preview, /Preview data is temporary/);
  state.data.goalDeployments = { p: { status: 'online', url: 'http://127.0.0.1:32100/' } };
  const hosted = () => String(ui.view([{ project: web, mission: { delivery } }], []));
  assert.match(hosted(), /href="http:\/\/127\.0\.0\.1:32100\/"/);
  state.data.goalDeployments.p.url = 'javascript:alert(1)';
  assert.doesNotMatch(hosted(), /Open app|javascript:/);
  const working = String(
    ui.view([{ project: web, mission: { status: 'running' }, active: { parallel: { status: 'running' } } }], [])
  );
  assert.match(working, /Two programmers/);
  assert.doesNotMatch(working, /Preview app/);
  await ui.handle('goal-preview', 'p');
  assert.deepEqual(sent, { path: '/api/goals/p/preview', input: { workspace: 'personal' } });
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

test('a corrected goal plan imports once and counts both planning turns', async t => {
  const f = await fixture(t, { correct: true });
  const { projectId, runId } = await f.post();
  await f.settled(projectId);
  assert.deepEqual(f.calls.slice(0, 3), ['scope', 'scope', 'execute']);
  assert.equal(f.app.store.get('runs', runId).importedTicketIds.length, 2);
  assert.equal(f.status(projectId).budget.spent, 300);
});
test('a corrected plan without new usage cannot reuse the first usage event', async t => {
  const f = await fixture(t, { correct: true, skipRetryUsage: true });
  const { runId } = await f.post();
  await until(() => f.app.store.get('runs', runId).status === 'failed');
  assert.match(f.app.store.get('runs', runId).error, /usage/);
  assert.deepEqual(f.calls, ['scope', 'scope']);
  assert.equal(f.app.store.all('tickets').length, 0);
});
test('thirteen linked slices deliver one tested product under one budget', async t => {
  const titles = Array.from({ length: 13 }, (_, i) => 'Stage ' + (i + 1));
  const f = await fixture(t, {
    titles,
    files: async ticket => {
      const i = ticket.goalPosition.index;
      const src = i === 1 ? '1' : "require('./stage" + (i - 1) + ".js') + 1";
      return {
        ['stage' + i + '.js']: 'module.exports=' + src + ';',
        ['stage' + i + '.test.js']:
          "require('node:test')('stage " +
          i +
          "',()=>require('node:assert').equal(require('./stage" +
          i +
          ".js')," +
          i +
          '));',
        ...(ticket.goalFinal
          ? { 'README.md': 'Run node start.js', 'start.js': "console.log(require('./stage13.js'))" }
          : {})
      };
    }
  });
  await assert.rejects(f.post({ maxMinutes: 1441 }), /minutes/);
  await assert.rejects(f.post({ maxTokens: 90000001 }), /tokens/);
  await assert.rejects(f.post({ product: 'shell' }), /product/);
  const { projectId } = await f.post({ maxMinutes: 1440, maxTokens: 90000000 });
  const delivery = await f.settled(projectId);
  assert.equal(f.status(projectId).limits.maxMinutes, 1440);
  assert.deepEqual(
    delivery.receipts.map(r => r.tests),
    titles.map((_, i) => i + 1)
  );
  assert.equal(delivery.tests.count, 13);
  assert.equal((await exec(process.execPath, ['start.js'], { cwd: delivery.path })).stdout, '13\n');
  assert.equal(f.calls.length, 27);
  assert.equal(f.app.store.all('notifications').filter(n => n.ticketId).length, 0);
});
test('a passing but shrinking test suite triggers automatic repair', async t => {
  const testFile = "require('node:test')('one',()=>{});";
  const f = await fixture(t, {
    files: async (ticket, dir, checks) => ({
      'app.test.js': testFile + (checks === 1 ? '' : "require('node:test')('two',()=>{});"),
      'app.js': 'module.exports = ' + checks + ';',
      ...(ticket.goalFinal ? { 'README.md': 'Run node app.js' } : {})
    })
  });
  const { projectId } = await f.post();
  const d = await f.settled(projectId);
  assert.equal(d.tests.count, 2);
  assert.ok(f.app.store.all('runs').some(r => r.error?.includes('inherited coverage')));
});
test(
  'a Python goal uses isolated unittest discovery and preserves its test profile on feedback',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, {
      native: true,
      titles: ['Product'],
      files: async (ticket, dir) => ({
        'README.md':
          'Run /usr/bin/python3 -B app.py' + ((await readdir(dir)).includes('app.py') ? '\nNode.js is optional.' : ''),
        'app.py': 'def answer(): return 2\n',
        'test_app.py':
          'import unittest, app\nclass Test(unittest.TestCase):\n def test_answer(self): self.assertEqual(app.answer(),2)\n'
      })
    });
    const { projectId } = await f.post({ goal: 'Build a Python 3 library.' });
    const d = await f.settled(projectId);
    assert.equal(d.tests.count, 1);
    assert.equal(f.app.store.get('projects', projectId).goalRuntime, 'python');
    assert.ok(!(await readdir(d.path)).includes('__pycache__'));
    const update = await f.post({ previousProjectId: projectId, goal: 'Add Node.js docs' });
    const next = await f.settled(update.projectId);
    assert.equal(f.app.store.get('projects', update.projectId).goalRuntime, 'python');
    assert.notEqual(next.path, d.path);
  }
);
test(
  'web app verifies an interactive path in isolated desktop and mobile browsers',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, {
      native: true,
      titles: ['Web app'],
      onReview: prompt => {
        assert.match(prompt, /desktop 1280×800 passed 3 browser steps/);
        assert.match(prompt, /mobile 390×844 passed 3 browser steps/);
        assert.match(prompt, /column headers observed at step\(s\) 3/);
        assert.match(prompt, /mobile .*words split across lines 1/);
        assert.match(prompt, /desktop .*?words split across lines 0/);
        assert.doesNotMatch(prompt.split("PEYTON'S OWN CHECKS:").at(-1).split('THE CHANGE')[0], /PrivateExample/);
      },
      files: async (ticket, dir) => {
        await mkdir(join(dir, 'web'), { recursive: true });
        return {
          'web/index.html':
            '<!doctype html><style>@media(max-width:500px){table{width:30px;table-layout:fixed;overflow-wrap:anywhere;}}</style><table><thead><tr><th>PrivateExample</th></tr></thead></table><button data-testid="go"  onclick="localStorage.setItem(&quot;n&quot;,2);this.textContent=2">Show</button><script>document.querySelector("button").textContent=localStorage.getItem("n")||"Show";</script>',
          'app.test.js':
            "require('node:test')('entry',()=>require('node:assert').match(require('node:fs').readFileSync('web/index.html','utf8'),/Show/));",
          'README.md': 'Open web/index.html',
          'peyton.browser.json': JSON.stringify({
            steps: [
              { action: 'click', testId: 'go' },
              { action: 'reload' },
              { action: 'text', testId: 'go', value: '2' }
            ]
          })
        };
      }
    });
    const { projectId } = await f.post({ goal: 'Build a static web app that displays two.' });
    const delivery = await f.settled(projectId);
    assert.deepEqual(delivery.viewports, ['desktop', 'mobile']);
    await until(() => f.app.store.all('local_settings').some(s => s.id === 'goal-deployment:' + projectId && s.port));
    const deployment = (await f.api('GET', '/api/state')).goalDeployments[projectId];
    assert.match(await (await fetch(deployment.url)).text(), /PrivateExample/);
    const setSite = (action, workspace = 'personal') =>
      f.api('POST', '/api/goals/' + projectId + '/deployment', { action, workspace });
    assert.equal((await setSite('stop', 'work')).status, 'blocked');
    assert.equal((await setSite('stop')).status, 'offline');
    assert.equal((await setSite('start')).url, deployment.url);
    assert.equal(f.app.store.all('runs').find(r => r.type === 'verification').report.coverage, 'browser-ui');
  }
);

test('browser recipes cannot redirect checks, mock results or omit meaningful evidence', async t => {
  const { goalBrowserProfile } = await import('../lib/goal-browser.mjs');
  const root = await mkdtemp(join(tmpdir(), 'peyton-recipe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = { 'web/index.html': { size: 20 }, 'peyton.browser.json': { size: 100 } };
  const steps = [
    { action: 'click', testId: 'add' },
    { action: 'text', testId: 'items', value: 'Added' }
  ];
  for (const body of [
    { steps, url: 'http://localhost:88' },
    { steps, mocks: [] },
    { steps, webRoot: '..' },
    { steps: steps.slice(0, 1) },
    { steps: [...steps.slice(0, 1), { action: 'text', testId: 'items', value: '' }] }
  ]) {
    await writeFile(join(root, 'peyton.browser.json'), JSON.stringify(body));
    await assert.rejects(goalBrowserProfile(root, manifest));
  }
});
test('large plan limit applies only to delegated goals and rejects oversized plans before import', async () => {
  const { validateResult } = await import('../lib/workers.mjs');
  const row = { title: 'Slice', requirements: 'Implement this slice', acceptance: 'AC1: It starts', phases: ['Build'] };
  const plan = { summary: 'Implement product', tickets: Array(64).fill(row) };
  assert.throws(() => validateResult(plan, 'scope'));
  assert.equal(validateResult(plan, 'scope', { brief: 'Build it.' }).tickets.length, 64);
  assert.throws(() => validateResult({ ...plan, tickets: [...plan.tickets, row] }, 'scope', { brief: 'Build it.' }));
});

test('a disputed command report gets one correction, fresh tests and independent review', async t => {
  const f = await fixture(t, { mismatch: 'fix' });
  const { projectId } = await f.post();
  await f.settled(projectId);
  assert.deepEqual(f.calls, ['scope', 'execute', 'execute', 'review', 'execute', 'review']);
  const edit = f.app.store.all('runs').find(r => r.type === 'execute');
  assert.equal(edit.rejectedCommands.audit.passed, false);
  assert.equal(edit.claimCheck.passed, true);
  assert.equal(edit.usage.inputTokens, 200);
  assert.equal(edit.usage.outputTokens, 100);
});
for (const mismatch of ['omit', 'reuse', 'wrong', 'echo'])
  test('command correction cannot remove or recycle disputed evidence: ' + mismatch, async t => {
    const f = await fixture(t, { mismatch });
    const { projectId } = await f.post();
    await until(() => f.status(projectId)?.status === 'stopped');
    assert.equal(f.status(projectId).delivery, null);
    assert.deepEqual(f.calls, ['scope', 'execute', 'execute']);
    assert.match(f.app.store.all('runs').find(r => r.type === 'execute').error, /fresh matching/);
  });

const assigned = { Left: ['left.js', 'left.test.js'], Right: ['right.js', 'right.test.js'] };
const unitFiles = (name, value) => ({
  [name + '.js']: 'module.exports=' + value + ';',
  [name + '.test.js']:
    "require('node:test')('" + name + "',()=>require('node:assert').equal(require('./" + name + ".js')," + value + '));'
});

test('verified siblings overlap in private copies and join only after both reviews with inherited coverage', async t => {
  const starts = new Map();
  const attempts = [];
  const f = await fixture(t, {
    titles: ['Common', 'Left', 'Right', 'Join'],
    assigned,
    files: async (ticket, dir) => {
      const key = ticket.title;
      if (key === 'Common') return unitFiles('base', 1);
      if (key === 'Join') {
        assert.equal(
          f.app.store
            .where('runs', 'projectId', ticket.projectId)
            .filter(r => r.type === 'review' && r.status === 'succeeded').length,
          3
        );
        return {
          'README.md': 'Run node main.js',
          'main.js': "console.log(require('./left.js')+require('./right.js'));"
        };
      }
      attempts.push(key);
      starts.set(key, dir);
      await until(() => starts.size === 2);
      assert.notEqual(starts.get('Left'), starts.get('Right'));
      assert.equal(await readFile(join(dir, 'base.js'), 'utf8'), 'module.exports=1;');
      if (key === 'Left') await until(() => f.app.store.all('tickets').some(t => t.title === 'Right' && t.verified));
      return unitFiles(key.toLowerCase(), key === 'Left' ? 3 : 4);
    }
  });
  const { projectId } = await f.post();
  await until(() => starts.size === 2 || f.status(projectId)?.status === 'stopped');
  const d = await f.settled(projectId);
  assert.equal(attempts.length, 2);
  assert.deepEqual(
    d.receipts.map(r => r.tests),
    [1, 2, 2, 3]
  );
  const [root, left, right, combined] = d.receipts;
  assert.deepEqual(combined.dependencies, [left.ticketId, right.ticketId]);
  assert.equal(left.base, root.tree);
  assert.equal(right.base, root.tree);
  assert.equal(combined.base, f.app.store.get('tickets', combined.ticketId).workCopy.combinedFingerprint);
  assert.equal((await exec(process.execPath, ['main.js'], { cwd: d.path })).stdout, '7\n');
  const runs = f.app.store
    .all('runs')
    .filter(r => r.type === 'execute' && [left.ticketId, right.ticketId].includes(r.ticketId));
  assert.ok(runs[0].startedAt < runs[1].endedAt && runs[1].startedAt < runs[0].endedAt);
  assert.ok(runs[0].tokenAllowance + runs[1].tokenAllowance <= 30000000 - 450);
});

test('sixteen independent workers feed asymmetric joins and a single checked product', async t => {
  t.mock.method(os, 'availableParallelism', () => 24);
  t.mock.method(os, 'totalmem', () => 64 * 2 ** 30);
  t.mock.method(process, 'availableMemory', () => 32 * 2 ** 30);
  const starts = new Map();
  const extra = Array.from({ length: 12 }, (_, i) => 'Module' + i);
  const branches = ['Left', 'Right', 'North', 'South', ...extra];
  const titles = ['Base', ...branches, 'East', 'West', 'Join'];
  const dependencies = [[], ...branches.map(() => [1]), [3, 4], [4, 5], [2, ...extra.map((_, i) => i + 6), 18, 19]];
  const f = await fixture(t, {
    titles,
    assigned,
    dependencies,
    files: async (ticket, dir) => {
      const key = ticket.title;
      assert.equal(starts.has(key), false);
      starts.set(key, dir);
      if (key === 'Base') return unitFiles('base', 2);
      if (branches.includes(key)) {
        await until(() => starts.size >= 17, 1500);
        // The next ready node should start without waiting for the
        // unrelated branches to finish or for a whole batch to settle.
        if (key === 'Left' || key === 'South') await until(() => starts.has('East'), 1500);
        return unitFiles(key.toLowerCase(), 2);
      }
      if (key === 'East' || key === 'West') {
        const files = await readdir(dir);
        assert.ok(files.includes('north.js') && files.includes('base.js'));
        assert.ok(files.includes(key === 'East' ? 'right.js' : 'south.js'));
        assert.ok(!files.includes('left.js'));
        return unitFiles(key.toLowerCase(), 2);
      }
      return {
        'README.md': 'Run node main.js',
        'main.js':
          "module.exports=require('./left')+require('./east')-require('./west'); if(require.main===module) console.log(module.exports);",
        'main.test.js': "require('node:test')('result',()=>require('node:assert').equal(require('./main'),2));"
      };
    }
  });
  const { projectId } = await f.post();
  const d = await f.settled(projectId);
  assert.equal(new Set(starts.values()).size, titles.length);
  assert.deepEqual(
    d.receipts.map(r => r.tests),
    [1, ...branches.map(() => 2), 4, 4, 20]
  );
  assert.deepEqual(
    d.receipts.map(r => r.dependencies),
    dependencies.map(ns => ns.map(n => d.receipts[n - 1].ticketId))
  );
  const runs = f.app.store.where('runs', 'projectId', projectId).filter(r => r.type === 'execute');
  assert.equal(runs.length, titles.length);
  const wave = runs.slice(1, 17);
  assert.equal(wave.length, 16);
  assert.ok(wave.every(a => wave.every(b => a.startedAt < b.endedAt)));
  assert.ok(wave.reduce((sum, r) => sum + r.tokenAllowance, 0) <= 30000000 - 450);
  assert.equal((await exec(process.execPath, ['main.js'], { cwd: d.path })).stdout, '2\n');
});

test('a concurrent ticket cannot ship undeclared files or reduce combined coverage', async t => {
  let tries = 0,
    joined = 0;
  const f = await fixture(t, {
    titles: ['Left', 'Right', 'Join'],
    assigned,
    files: async (ticket, dir) => {
      if (ticket.title === 'Join') {
        if (++joined === 1) await rm(join(dir, 'left.test.js'));
        return { 'README.md': 'use both modules', ...(joined === 2 ? unitFiles('left', 2) : {}) };
      }
      if (ticket.title === 'Right') return unitFiles('right', 1);
      if (++tries === 1) return { ...unitFiles('left', 2), 'wrong.js': '// undeclared' };
      await rm(join(dir, 'wrong.js'));
      return unitFiles('left', 2);
    }
  });
  const { projectId } = await f.post();
  const d = await f.settled(projectId);
  assert.equal(tries, 2);
  assert.equal(joined, 2);
  assert.equal(d.tests.count, 2);
  assert.ok(!(await readdir(d.path)).includes('wrong.js'));
});

test('Stop cancels both active tickets and prevents the integration run', async t => {
  const signals = [];
  const f = await fixture(t, {
    titles: ['Left', 'Right', 'Join'],
    assigned,
    run: signal =>
      new Promise((resolve, reject) => {
        signals.push(signal);
        signal.addEventListener('abort', () => reject(Error('stopped')), { once: true });
      })
  });
  const { projectId } = await f.post();
  await until(() => signals.length === 2);
  await f.api('POST', '/api/projects/' + projectId + '/autopilot', { action: 'stop' });
  await until(() => f.app.store.all('runs').every(r => r.status !== 'running'));
  assert.ok(signals.every(s => s.aborted));
  assert.equal(f.status(projectId).delivery, null);
  assert.deepEqual(f.calls, ['scope', 'execute', 'execute']);
});

test('integration inherits disjoint edits and automatically repairs marker residue before any product command runs', async t => {
  const appSource = (left, right) =>
    `exports.left = ${left};\nexports.sum = () => exports.left + exports.right;\nexports.right = ${right};\n`;
  const regression = (name, expression) =>
    `require('node:test')('${name}',()=>require('node:assert').equal(require('./app').${expression},2));`;
  const seen = [];
  const f = await fixture(t, {
    titles: ['Foundation', 'Left', 'Right', 'Join'],
    dependencies: [[], [1], [1], [2, 3]],
    files: async (ticket, dir, checks) => {
      if (ticket.title === 'Foundation')
        return { ...unitFiles('base', 2), 'app.js': appSource(0, 0), 'policy.txt': 'base policy\n' };
      if (ticket.title === 'Left' || ticket.title === 'Right') {
        const left = ticket.title === 'Left',
          key = ticket.title.toLowerCase();
        return {
          'app.js': left ? appSource(2, 0) : appSource(0, 2),
          'policy.txt': key + ' policy\n',
          [key + '.test.js']: regression(key, key)
        };
      }
      assert.equal(await readFile(join(dir, 'app.js'), 'utf8'), appSource(2, 2));
      assert.deepEqual(ticket.workCopy.conflictPaths, ['policy.txt']);
      const disputed = await readFile(join(dir, 'policy.txt'), 'utf8');
      assert.match(disputed, /PEYTON_CONFLICT/);
      assert.match(disputed, /left policy/);
      assert.match(disputed, /right policy/);
      seen.push(checks);
      // The first attempt leaves the disputed text untouched. No test
      // reads it, so only the host's marker check can trigger this repair.
      if (seen.length === 1)
        return {
          'README.md': 'Run node example.js',
          'example.js': "console.log(require('./app').sum()/2);",
          'example.test.js': regression('combined', 'sum()/2')
        };
      return { 'policy.txt': 'left and right policy\n' };
    }
  });
  const { projectId } = await f.post();
  const delivery = await f.settled(projectId);
  assert.deepEqual(seen, [3, 3], 'the marked attempt must not execute a product command');
  assert.deepEqual(
    delivery.receipts.map(r => r.tests),
    [1, 2, 2, 4]
  );
  const final = delivery.receipts.at(-1);
  const runs = f.app.store.where('runs', 'ticketId', final.ticketId);
  assert.deepEqual(
    runs.filter(r => r.type === 'verification').map(r => r.report?.passed),
    [false, true]
  );
  assert.equal(runs.filter(r => r.type === 'review').length, 1);
  assert.equal(await readFile(join(delivery.path, 'policy.txt'), 'utf8'), 'left and right policy\n');
  assert.equal((await exec(process.execPath, ['example.js'], { cwd: delivery.path })).stdout, '2\n');
});

test('self-hosting selects the signed-in SQL contract and never requests public publication', async t => {
  const f = await fixture(t, {
    scope: async () => {
      throw Error('End fixture after verifying project options.');
    }
  });
  await assert.rejects(f.post({ product: 'self-hosted', cloudTeam: 'public' }), /Personal self-hosted/);
  const { projectId } = await f.post({ product: 'self-hosted' });
  const p = f.app.store.get('projects', projectId);
  assert.ok(p.goalWeb && p.goalApi && p.goalSelfHosted && p.goalPersistent);
  assert.equal(p.goalCloud, undefined);
  assert.equal(p.cloudRoot, undefined);
  assert.equal(p.cloudTeam, undefined);
  await assert.rejects(f.settled(projectId), /End fixture/);
});

test('a no-edit response to a goal rejection returns the exact tested change to independent review', async t => {
  const reviews = [];
  const f = await fixture(t, { titles: ['Function'], reconsider: 'once', onReview: prompt => reviews.push(prompt) });
  const { projectId } = await f.post();
  const delivery = await f.settled(projectId);
  assert.deepEqual(f.calls, ['scope', 'execute', 'review', 'execute', 'review']);
  const runs = f.app.store.where('runs', 'projectId', projectId);
  assert.equal(runs.filter(r => r.type === 'verification').length, 1);
  assert.equal(delivery.receipts[0].buildRunId, runs.find(r => r.type === 'execute').id);
  assert.equal(delivery.receipts[0].reviewRunId, runs.at(-1).id);
  assert.match(reviews[1], /Current ticket passed 1 tests?/);
  assert.match(reviews[1], /Missing assertion/);
  assert.doesNotMatch(reviews[1], /Untrusted builder/);
  const mission = (await f.api('GET', '/api/state')).autopilot.find(m => m.projectId === projectId);
  assert.deepEqual(
    mission.progress.replans.map(step => [step.trigger, step.stage]),
    [['review', 'verified']]
  );
});

test('repeated no-edit objections exhaust review attempts without delivering', async t => {
  const prompts = [];
  const f = await fixture(t, { titles: ['Function'], reconsider: 'always', onExecute: prompt => prompts.push(prompt) });
  const { projectId } = await f.post();
  await until(() => f.status(projectId)?.status === 'stopped');
  assert.equal(f.calls.filter(c => c === 'review').length, 3);
  assert.match(prompts[1], /Trace each blocking finding \(AC1\)/);
  assert.match(prompts[2], /previous repair left the tested files unchanged/);
  const mission = (await f.api('GET', '/api/state')).autopilot.find(m => m.projectId === projectId);
  assert.deepEqual(
    mission.progress.replans.map(step => step.stage),
    ['superseded', 'held']
  );
  assert.ok(!f.status(projectId).delivery);
  assert.ok(!f.app.store.where('tickets', 'projectId', projectId)[0].verified);
});

for (const noEdit of [false, true])
  test(
    'review subtasks preserve the intermediate check and independent review ' +
      (noEdit ? 'on a second turn with no edit' : 'after a second edit'),
    async t => {
      const prompts = [];
      const f = await fixture(t, {
        titles: ['Function'],
        noEdit,
        acceptance: 'AC1: Return two.\nAC2: Show an example.',
        rejection: {
          verdict: 'changes_requested',
          summary: 'Two separate issues',
          criteria: ['AC1', 'AC2'].map(id => ({ id, status: 'not_met', evidence: 'Missing.' })),
          findings: ['app.js', 'example.js'].map((file, i) => ({
            severity: 'blocker',
            file,
            line: 1,
            breaks: 'AC' + (i + 1),
            issue: 'Return two.',
            fix: 'Show the expected value.'
          }))
        },
        onExecute: p => prompts.push(p),
        files: async (_, dir, round) =>
          round === 0
            ? {
                'app.js': 'module.exports = () => 1;',
                'example.js': noEdit ? "console.log(require('./app.js')());" : 'console.log(1)',
                'app.test.js':
                  "require('node:test')('number',()=>require('node:assert').equal(typeof require('./app.js')(),'number'));",
                'README.md': 'Run node example.js'
              }
            : round === 1
              ? { 'app.js': 'module.exports = () => 2;' }
              : { 'example.js': "console.log(require('./app.js')());" }
      });
      const { projectId } = await f.post();
      const delivery = await f.settled(projectId);
      assert.match(prompts[1], /Part 1 of 2. Address AC1/);
      assert.match(prompts[2], /Part 2 of 2.*Address AC2/);
      const runs = f.app.store.where('runs', 'projectId', projectId);
      assert.deepEqual(
        runs.map(r => r.type),
        [
          'scope',
          'execute',
          'verification',
          'review',
          'execute',
          'verification',
          'execute',
          ...(noEdit ? [] : ['verification']),
          'review'
        ]
      );
      const mission = (await f.api('GET', '/api/state')).autopilot.find(m => m.projectId === projectId);
      const [step] = mission.progress.replans;
      assert.equal(step.stage, 'verified');
      assert.deepEqual(step.split, [['AC1'], ['AC2']]);
      assert.equal(step.checkpoint.checkId, runs[5].id);
      assert.equal(delivery.receipts[0].checksRunId, runs[noEdit ? 5 : 7].id);
      assert.equal(delivery.receipts[0].reviewRunId, runs.at(-1).id);
      assert.equal((await exec(process.execPath, ['example.js'], { cwd: delivery.path })).stdout, '2\n');
    }
  );
for (const repeat of [false, true])
  test(
    'browser-only failure ' +
      (repeat ? 'replaces failed confirmation with a repair' : 'requires two clean checks before review'),
    async t => {
      let count = 0;
      const f = await fixture(t, {
        titles: ['Web app'],
        browserImpl: async config => {
          count++;
          const passed = count !== 1 && (!repeat || count !== 3);
          return {
            passed,
            viewports: config.viewports.map(v => ({ ...v, passed })),
            checks: config.viewports.map(v => ({ viewport: v.name, passed })),
            evidenceFiles: []
          };
        },
        files: async (_, dir, round) => {
          await mkdir(join(dir, 'web'), { recursive: true });
          const index = '<button data-testid="go" onclick="this.textContent=2">Show</button>';
          if (round) return { 'web/index.html': index + '\n' };
          return {
            'web/index.html': index,
            'app.test.js':
              "require('node:test')('entry',()=>require('node:assert').match(require('node:fs').readFileSync('web/index.html','utf8'),/Show/));",
            'README.md': 'Open web/index.html',
            'peyton.browser.json': JSON.stringify({
              steps: [
                { action: 'click', testId: 'go' },
                { action: 'text', testId: 'go', value: '2' }
              ]
            })
          };
        }
      });
      const { projectId } = await f.post({ goal: 'Build a static web app that displays two.' });
      const delivery = await f.settled(projectId);
      const checks = f.app.store.where('runs', 'projectId', projectId).filter(r => r.type === 'verification');
      assert.deepEqual(
        checks.map(r => r.status),
        repeat ? ['failed', 'succeeded', 'failed', 'succeeded'] : ['failed', 'succeeded', 'succeeded']
      );
      assert.equal(new Set(checks.slice(0, 3).map(r => r.postBuild.buildRunId)).size, 1);
      assert.equal(delivery.receipts[0].checksRunId, checks.at(-1).id);
      assert.equal(f.calls.filter(c => c === 'execute').length, repeat ? 2 : 1);
      const mission = (await f.api('GET', '/api/state')).autopilot.find(m => m.projectId === projectId);
      assert.equal(mission.progress.replans[0].replay.first, checks[1].id);
      assert.deepEqual(
        mission.progress.replans.map(step => step.stage),
        repeat ? ['superseded', 'verified'] : ['verified']
      );
    }
  );

test('a large dependency becomes two verified tickets without changing its original acceptance contract', async t => {
  const criteria = Array.from({ length: 9 }, (_, i) => 'AC' + (i + 1) + ': Two is returned for input ' + i + '.').join(
    '\n'
  );
  const f = await fixture(t, {
    dependencies: [[], [1]],
    acceptanceByTicket: [criteria],
    files: ticket =>
      ticket.title.startsWith('First slice')
        ? {
            'app.js': 'module.exports = () => 2;',
            'app.test.js': "require('node:test')('two',()=>require('node:assert').equal(require('./app.js')(0),2));"
          }
        : ticket.title === 'Function'
          ? {
              'cases.test.js':
                "require('node:test')('two for every input',()=>{ for(let i=0;i<9;i++)require('node:assert').equal(require('./app.js')(i),2); });"
            }
          : { 'README.md': 'Run node example.js', 'example.js': "console.log(require('./app.js')(1));" }
  });
  const { projectId } = await f.post();
  const delivery = await f.settled(projectId);
  const state = f.status(projectId);
  const [first, second] = state.ticketIds;
  assert.deepEqual(state.restructures, [{ original: 1, reason: 'large', prepId: first, integrationId: second }]);
  assert.deepEqual(
    delivery.receipts.map(r => r.dependencies),
    [[], [first], [second]]
  );
  assert.equal(f.app.store.get('tickets', second).acceptance, criteria);
  assert.equal(f.app.store.get('runs', state.goalRunId).result.tickets.length, 2);
  assert.equal(f.calls.filter(c => c === 'review').length, 3);
  assert.equal(delivery.tests.count, 2);
});

test('two failed builds on a recovered graph parent insert a reviewed regression gate before the untouched sink', async t => {
  const failure = { passed: false, exitCode: 1, log: 'AssertionError', error: 'Failed' };
  const f = await fixture(t, {
    dependencies: [[], [1]],
    checkResponses: [failure, failure],
    files: (ticket, folder, checks) =>
      ticket.title === 'Function'
        ? {
            'app.js': 'module.exports = () => ' + checks + ';',
            'app.test.js': "require('node:test')('two',()=>require('node:assert').equal(require('./app.js')(),2));"
          }
        : ticket.title.startsWith('Regression coverage')
          ? {
              'boundary.test.js':
                "require('node:test')('boundary',()=>require('node:assert').equal(require('./app.js')(null),2));"
            }
          : { 'README.md': 'Run node example.js', 'example.js': "console.log(require('./app.js')());" }
  });
  const { projectId } = await f.post();
  const delivery = await f.settled(projectId);
  const state = f.status(projectId);
  const [first, second, last] = state.ticketIds;
  assert.deepEqual(state.restructures, [{ original: 2, reason: 'recovery', prepId: second, integrationId: last }]);
  assert.deepEqual(
    delivery.receipts.map(r => r.dependencies),
    [[], [first], [second]]
  );
  assert.deepEqual(state.roadmap.milestones, [{ checkpoint: last, epics: [[first, second]] }]);
  assert.equal(delivery.tests.count, 2);
  assert.equal(f.calls.filter(c => c === 'review').length, 3);
  const plan = f.app.store.get('runs', state.goalRunId);
  assert.deepEqual(plan.result.tickets[1].dependsOn, [1]);
  assert.equal(plan.startedAt, state.budget.startedAt);
  assert.equal(plan.goal.maxTokens, state.limits.maxTokens);
});

for (const graph of [true, false]) {
  test(
    'a regression gate protects an intermediate ' +
      (graph ? 'fan-out and join' : 'serial ticket') +
      ' and leaves the delivery contract intact',
    async t => {
      const failure = { passed: false, exitCode: 1, log: 'AssertionError', error: 'Failed' };
      const f = await fixture(t, {
        titles: ['Function', 'Left', 'Right', 'Example'],
        dependencies: graph ? [[], [1], [1], [2, 3]] : undefined,
        checkResponses: [failure, failure],
        files: (ticket, folder, checks) => {
          if (ticket.title === 'Function')
            return {
              'app.js': 'module.exports = () => ' + checks + ';',
              'app.test.js': "require('node:test')('two',()=>require('node:assert').equal(require('./app.js')(),2));"
            };
          if (ticket.title.startsWith('Regression coverage'))
            return {
              'boundary.test.js':
                "require('node:test')('boundary',()=>require('node:assert').equal(require('./app.js')(null),2));"
            };
          if (ticket.title === 'Example')
            return { 'README.md': 'Run node example.js', 'example.js': "console.log(require('./app.js')());" };
          return { [ticket.title + '.js']: "module.exports=require('./app.js')();" };
        }
      });
      const { projectId } = await f.post();
      const delivery = await f.settled(projectId);
      const state = f.status(projectId);
      const [first, gate, left, right, last] = state.ticketIds;
      assert.deepEqual(state.restructures, [{ original: 2, reason: 'recovery', prepId: gate, integrationId: left }]);
      assert.deepEqual(
        delivery.receipts.map(r => r.dependencies),
        [[], [first], [gate], graph ? [gate] : [left], graph ? [left, right] : [right]]
      );
      assert.equal(delivery.tests.count, 2);
      assert.equal(f.calls.filter(c => c === 'review').length, 5);
      const plan = f.app.store.get('runs', state.goalRunId);
      assert.deepEqual(
        plan.result.tickets.map(t => t.dependsOn),
        graph ? [[], [1], [1], [2, 3]] : Array(4).fill(undefined)
      );
      const sink = f.app.store.get('tickets', last);
      assert.deepEqual(sink.goalPosition, { index: 5, total: 5, next: null });
      assert.equal(sink.goalFinal, true);
      assert.ok(sink.requirements.includes(request.goal));
      if (graph) assert.match(sink.requirements, /Direct prerequisites in the plan \(1-based\): 3, 4\./);
      assert.equal(f.app.store.get('tickets', gate).goalFinal, false);
      assert.equal(state.budget.startedAt, plan.startedAt);
    }
  );
}

test('architectural follow-ups repair cosmetic changes before review and certify the final extraction', async t => {
  const { architectureOpportunity, architectureGoal } = await import('../lib/goal-architecture.mjs');
  const bodies = Array.from(
    { length: 12 },
    (_, i) => 'function render' + i + '(screen){\n' + '  screen.createElement("section");\n'.repeat(16) + '}\n'
  ).join('');
  const head = 'await Promise.resolve(); await Promise.resolve();\n';
  const original = head + bodies + 'render0(document);';
  const plan = architectureOpportunity(new Map([['/app.mjs', { body: Buffer.from(original) }]]));
  assert.equal(plan.before, 207);
  let attempt = 0;
  const f = await fixture(t, {
    titles: ['Rendering'],
    browserImpl: async config => ({
      passed: true,
      viewports: config.viewports.map(v => ({ ...v, passed: true })),
      checks: config.viewports.map(v => ({ viewport: v.name, passed: true })),
      evidenceFiles: []
    }),
    files: async (_, dir) => {
      await mkdir(join(dir, 'web'), { recursive: true });
      await mkdir(join(dir, 'test'), { recursive: true });
      if (!attempt++)
        return {
          'web/index.html':
            '<button data-testid="go" onclick="this.textContent=2">Show</button><script type="module" src="./app.mjs"></script>',
          'web/app.mjs': original,
          'test/entry.test.mjs':
            "import test from 'node:test';import assert from 'node:assert';import fs from 'node:fs';test('entry',()=>assert.match(fs.readFileSync('web/index.html','utf8'),/Show/));",
          'README.md': 'Open the home page.',
          'peyton.browser.json': JSON.stringify({
            steps: [
              { action: 'click', testId: 'go' },
              { action: 'text', testId: 'go', value: '2' }
            ]
          })
        };
      if (attempt === 2) return { 'web/app.mjs': original.replaceAll('\n', ' ') };
      const cut = bodies.indexOf('function render3');
      return {
        'web/app.mjs': "import {render0} from './sections.mjs';\n" + head + bodies.slice(cut) + 'render0(document);',
        'web/sections.mjs': 'export ' + bodies.slice(0, cut),
        'test/sections.test.mjs':
          "import test from 'node:test';import assert from 'node:assert';import {render0 as draw} from '../web/sections.mjs';test('render',()=>{let calls=0;draw({createElement:()=>calls++}); assert.equal(calls,16)});",
        'README.md': 'Open the home page. Sections are rendered separately.'
      };
    }
  });
  const first = await f.post({ product: 'self-hosted', goal: 'Build a web tool.', goalArchitecture: plan });
  await f.settled(first.projectId);
  assert.equal(f.app.store.get('projects', first.projectId).goalArchitecture, undefined);
  // Simulate the coordinator-only authorization on the successor. A public
  // request alone cannot set this flag or alter the original project.
  const { put } = f.app.store;
  t.mock.method(f.app.store, 'put', (table, row) =>
    put(
      table,
      table === 'projects' && row.previousProjectId === first.projectId ? { ...row, goalArchitecture: plan } : row
    )
  );
  const second = await f.post({ previousProjectId: first.projectId, goal: architectureGoal(plan) });
  const delivery = await f.settled(second.projectId);
  assert.deepEqual(delivery.architecture, { before: 207, after: 156, extracted: 51 });
  assert.equal(delivery.tests.count, 2);
  assert.deepEqual(f.calls, ['scope', 'execute', 'review', 'scope', 'execute', 'execute', 'review']);
});

for (const remote of [false, true])
  test(
    'two managed projects build concurrently during ' +
      (remote ? 'offloaded coding on a single-slot coordinator' : 'local coding'),
    async t => {
      if (remote) {
        const original = process.env.PEYTON_GOAL_WORKERS;
        process.env.PEYTON_GOAL_WORKERS = 'first,second';
        t.after(() => {
          if (original === undefined) delete process.env.PEYTON_GOAL_WORKERS;
          else process.env.PEYTON_GOAL_WORKERS = original;
        });
      }
      t.mock.method(os, 'availableParallelism', () => (remote ? 2 : 5));
      t.mock.method(os, 'totalmem', () => 8 * 2 ** 30);
      t.mock.method(process, 'availableMemory', () => 7 * 2 ** 30);
      const started = Promise.withResolvers(),
        release = Promise.withResolvers();
      let first = true;
      const f = await fixture(t, {
        titles: ['Build'],
        browserImpl: async config => ({
          passed: true,
          viewports: config.viewports.map(v => ({ ...v, passed: true })),
          checks: config.viewports.map(v => ({ viewport: v.name, passed: true })),
          evidenceFiles: []
        }),
        files: async (ticket, dir, checks, onRemote) => {
          if (first) {
            first = false;
            if (remote) onRemote(true);
            started.resolve();
            await release.promise;
          }
          await mkdir(join(dir, 'web'), { recursive: true });
          return {
            'web/index.html': '<button data-testid="go" onclick="this.textContent=2">Show</button>',
            'entry.test.mjs':
              "import test from 'node:test';import assert from 'node:assert';import fs from 'node:fs';test('entry',()=>assert.match(fs.readFileSync('web/index.html','utf8'),/Show/));",
            'README.md': 'Build ' + ticket.projectId,
            'peyton.browser.json': JSON.stringify({
              steps: [
                { action: 'click', testId: 'go' },
                { action: 'text', testId: 'go', value: '2' }
              ]
            })
          };
        }
      });
      const input = { product: 'self-hosted', care: true, goal: 'Build a web tool.' };
      const a = await f.post(input);
      let b, second, watchdog;
      try {
        await Promise.race([
          started.promise,
          new Promise((_, reject) => setTimeout(() => reject(Error('First job did not start')), 8000).unref())
        ]);
        await assert.rejects(f.post({ product: 'self-hosted' }), /idle/);
        await assert.rejects(f.post({ product: 'web', goalFamilyId: 'fake' }), /idle/);
        b = await f.post(input);
        second = await Promise.race([
          f.settled(b.projectId),
          new Promise((_, reject) => {
            watchdog = setTimeout(
              () =>
                reject(
                  Error(
                    'Second build blocked: ' +
                      JSON.stringify(f.app.store.all('runs').map(r => [r.type, r.status, r.error, r.goalError]))
                  )
                ),
              13000
            ).unref();
          })
        ]);
        assert.equal(f.status(a.projectId).status, 'running');
        assert.equal(await readFile(join(second.path, 'README.md'), 'utf8'), 'Build ' + b.projectId);
      } finally {
        // The timeout reads the fixture database for diagnostics. Never let it outlive the race.
        clearTimeout(watchdog);
        release.resolve();
      }
      const one = await f.settled(a.projectId);
      assert.notEqual(one.hash, second.hash);
      assert.equal(await readFile(join(one.path, 'README.md'), 'utf8'), 'Build ' + a.projectId);
    }
  );

test('goal journeys can grow beyond 40 steps without dropping repeated or reordered checks', async t => {
  const { journeyRegression, goalBrowserProfile } = await import('../lib/goal-browser.mjs');
  const { browserProfile } = await import('../lib/browser-verification.mjs');
  const create = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'peyton-regression-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };
  const old = await create(),
    next = await create();
  const files = { 'web/index.html': { size: 20 }, 'peyton.browser.json': { size: 4000 } };
  const save = (root, steps) => writeFile(join(root, 'peyton.browser.json'), JSON.stringify({ steps }));
  const click = { action: 'click', testId: 'add' },
    check = { action: 'text', testId: 'items', value: 'Added' };
  const steps = Array.from({ length: 20 }, () => [click, check]).flat();
  await save(old, steps);
  const extended = [
    ...steps.slice(0, 20),
    { action: 'reload' },
    check,
    { action: 'reload' },
    check,
    ...steps.slice(20)
  ];
  const compare = async actions => {
    await save(next, actions);
    return journeyRegression(old, files, next, files);
  };
  assert.equal(await compare(extended), '');
  assert.equal((await goalBrowserProfile(next, files)).steps.length, 44);
  assert.throws(() => browserProfile({ steps: extended, webRoot: 'web' }, p => p), /1–40/);
  assert.match(await compare(extended.slice(1)), /Restore every prior/);
  assert.match(await compare([...steps.slice(0, -2), check, click]), /step 40/);
  assert.equal(await compare([...extended, ...extended, ...steps.slice(0, 8)]), '');
  assert.match(await compare([...extended, ...extended, ...steps.slice(0, 9)]), /96 steps/);
});

test('delivery ties remote imports to the same locally verified and reviewed ticket trees', async t => {
  const f = await fixture(t, { imported: true });
  const { projectId } = await f.post({});
  const delivery = await f.settled(projectId);
  assert.equal(delivery.receipts.length, 2);
  for (const receipt of delivery.receipts) {
    assert.deepEqual(receipt.privateImport, { worker: 2, recovered: true, hash: receipt.tree });
    assert.equal(f.app.store.get('runs', receipt.checksRunId).report.tree, receipt.tree);
    assert.equal(f.app.store.get('runs', receipt.reviewRunId).review.verdict, 'approve');
  }
});

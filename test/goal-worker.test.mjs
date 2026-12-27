import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { goalWorkerRequest } from './fixtures/goal-worker-request.mjs';
import { createGoalWorkerPool as createPool, releaseHash, goalWorkerStatus } from '../lib/goal-worker.mjs';
import { packTree, unpackTree, importTree } from '../lib/goal-worker-tree.mjs';
import { validateResult } from '../lib/workers.mjs';

const keyHeader = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
// Isolate transport timing and cancellation from scanning. Test the real scan separately.
const createGoalWorkerPool = (aliases, options) => createPool(aliases, { inspect: async () => {}, ...options });
async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'peyton-workers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = await goalWorkerRequest(root);
  return { root, request };
}

test('two trusted guests receive independent turns and return tracked text and usage via actual worker stdio', async t => {
  const { root, request } = await fixture(t);
  const next = await goalWorkerRequest(join(root, 'other'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await copyFile('test/fixtures/goal-worker-cli.mjs', join(bin, 'codex'));
  await chmod(join(bin, 'codex'), 0o700);
  await symlink(process.execPath, join(bin, 'node'));
  const hosts = [];
  const pool = createGoalWorkerPool('first,second', {
    start(executable, args, options) {
      assert.equal(executable, '/usr/bin/ssh');
      assert.ok(args.includes('-oStrictHostKeyChecking=yes'));
      assert.ok(args.includes('-oBatchMode=yes'));
      assert.deepEqual(Object.keys(options.env), ['PATH', 'HOME']);
      assert.ok(!JSON.stringify(args).includes(request.prompt));
      hosts.push(args.at(-2));
      return spawn(process.execPath, ['scripts/goal-worker.mjs'], { env: { PATH: bin, HOME: root, TMPDIR: root } });
    }
  });
  await writeFile(join(next.directory, 'input.txt'), 'x'.repeat(300000));
  const results = await Promise.all([pool(request, validateResult), pool(next, validateResult)]);
  assert.deepEqual(hosts.sort(), ['first', 'second']);
  for (const [i, job] of [request, next].entries()) {
    assert.equal(results[i].outcome, 'completed');
    assert.equal(
      await readFile(join(job.directory, 'result.txt'), 'utf8'),
      'Guest received ' + (i ? 'x'.repeat(300000) : 'synthetic data')
    );
    assert.deepEqual(job.events.find(e => e.type === 'usage').usage, { input_tokens: 123, output_tokens: 45 });
    assert.equal(job.events.find(e => e.type === 'command_execution').exitCode, 0);
    assert.deepEqual(job.events.find(e => e.type === 'file_change').changes, [{ path: 'result.txt' }]);
    assert.match(job.events.at(-1).text, /Private goal worker/);
  }
});

test('rejects unsafe aliases, excludes Work and unrelated edits, never dispatches sensitive files or links', async t => {
  const { root, request } = await fixture(t);
  for (const name of ['-i', 'guest -p 123', 'a,,c', 'guest@domain', 'x,x', 'x\ny'])
    assert.throws(() => createGoalWorkerPool(name));
  const pool = createGoalWorkerPool('first', {
    start() {
      assert.fail('never connect');
    }
  });
  for (const edit of [
    { provider: 'openrouter' },
    { queueId: null },
    { type: 'review' },
    { tokenAllowance: undefined },
    { allowEdits: false }
  ]) {
    assert.equal(await pool({ ...request, run: { ...request.run, ...edit } }, validateResult), undefined);
  }
  for (const edit of [{ credentials: {} }, { images: ['private.png'] }, { prompt: keyHeader }, { directory: root }]) {
    assert.equal(await pool({ ...request, ...edit }, validateResult), undefined);
  }
  request.run.context.project.workspace = 'work';
  request.run.context.ticket.workspace = 'work';
  assert.equal(await pool(request, validateResult), undefined);
  request.run.context.project.workspace = request.run.context.ticket.workspace = 'personal';
  for (const [name, value] of [
    ['.env', 'example'],
    ['secret.key', 'example'],
    ['bad.js', Buffer.from([0xff])],
    ['bad.txt', keyHeader]
  ]) {
    const path = join(request.directory, name);
    await writeFile(path, value);
    assert.equal(await pool(request, validateResult), undefined);
    await rm(path);
  }
  await symlink(root, join(request.directory, 'link'));
  assert.equal(await pool(request, validateResult), undefined);
});

test('stale base, changed bytes, unsafe names, case collisions and cancellation never replace the ticket copy', async t => {
  const {
    root,
    request: { directory }
  } = await fixture(t);
  const original = await packTree(directory);
  const target = join(root, 'target');
  await unpackTree(target, original);
  await writeFile(join(target, 'new.txt'), 'new');
  const changed = await packTree(target);
  const controller = new AbortController();
  for (const path of [
    '../escape',
    'node_modules/dep.js',
    'lib/../key',
    '.ssh/id',
    '/absolute',
    'INPUT.txt',
    'new.txt/child'
  ]) {
    const bad = structuredClone(changed);
    bad.entries.push({ path, mode: 0o644, text: 'hi' });
    await assert.rejects(importTree(directory, original.hash, bad, controller.signal));
  }
  const corrupted = structuredClone(changed);
  corrupted.entries[0].text = 'corrupt';
  await assert.rejects(importTree(directory, original.hash, corrupted, controller.signal));
  controller.abort();
  await assert.rejects(importTree(directory, original.hash, changed, controller.signal));
  assert.deepEqual(await packTree(directory), original);
  await writeFile(join(directory, 'input.txt'), 'local');
  await assert.rejects(importTree(directory, original.hash, changed, new AbortController().signal));
  assert.equal(await readFile(join(directory, 'input.txt'), 'utf8'), 'local');
});

function mockGuest(reply) {
  return spawn(process.execPath, [
    '-e',
    `console.log(JSON.stringify({ready:"${releaseHash()}"}));process.stdin.once("data",chunk=>{${reply}})`
  ]);
}
test('incompatible guest is skipped before source transfer and lost turns never replay', async t => {
  const { request } = await fixture(t);
  const hosts = [];
  const pool = createGoalWorkerPool('stale,broken,third', {
    start(_, args) {
      hosts.push(args.at(-2));
      return args.at(-2) === 'stale'
        ? spawn(process.execPath, ['-e', 'console.log(JSON.stringify({ready:"wrong"}))'])
        : mockGuest('process.exit(1)');
    }
  });
  await assert.rejects(pool(request, validateResult), /invalid response/);
  assert.deepEqual(hosts, ['stale', 'broken']);
  await assert.rejects(readFile(join(request.directory, 'result.txt')));
  const offline = createGoalWorkerPool('offline', {
    start() {
      return spawn('/unavailable/ssh', []);
    }
  });
  assert.equal(await offline(request, validateResult), undefined);
  assert.match(request.events.at(-1).text, /locally/);
});

test('cancellation and deadlines terminate an unresponsive guest', async t => {
  const { request } = await fixture(t);
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let child;
    const pool = createGoalWorkerPool('first', {
      timeoutMs: cancel ? 5000 : 100,
      start() {
        child = mockGuest('setInterval(()=>{},1000)');
        if (cancel) setTimeout(() => controller.abort(), 20);
        return child;
      }
    });
    await assert.rejects(pool({ ...request, signal: controller.signal }, validateResult), /cancelled|timed out/);
    assert.equal(child.killed, true);
  }
});

test('invalid results, missing or excessive usage and forged bases cannot replace the original tree', async t => {
  const { request } = await fixture(t);
  const original = await packTree(request.directory);
  const valid = { outcome: 'completed', summary: 'reported', deliverables: [], questions: [] };
  const proposed = { entries: [], hash: (await import('../lib/ticket-workspace.mjs')).treeFingerprint({}) };
  for (const [result, base, tokens] of [
    [valid, original.hash, null],
    [valid, original.hash, 50001],
    [{}, original.hash, 2],
    [valid, 'wrong', 2]
  ]) {
    const event = { type: 'usage', text: 'usage', usage: { input_tokens: tokens, output_tokens: 1 } };
    const response = { result, base, tree: proposed };
    const pool = createGoalWorkerPool('first', {
      start() {
        return mockGuest(`
        ${tokens ? 'console.log(JSON.stringify(' + JSON.stringify({ event }) + '));' : ''}
        console.log(JSON.stringify(${JSON.stringify(response)}));process.stdin.destroy();
      `);
      }
    });
    await assert.rejects(pool(request, validateResult));
    assert.deepEqual(await packTree(request.directory), original);
  }
});

test('private credential values in a prompt are held locally before an SSH connection opens', async t => {
  const { request, root } = await fixture(t);
  const apiKey = 'synthetic local configuration value';
  await writeFile(join(root, 'connections.private.json'), JSON.stringify({ vendor: { apiKey } }));
  request.artifactDir = join(root, 'runs', 'worker');
  request.prompt = 'Do not dispatch ' + apiKey;
  const pool = createPool('first', {
    start() {
      assert.fail('never connect');
    }
  });
  assert.equal(await pool(request, validateResult), undefined);
});

test('one slot per alias sends overflow to the coordinator and releases the guest on cancellation', async t => {
  const { request, root } = await fixture(t);
  const next = await goalWorkerRequest(join(root, 'other'));
  const ready = Promise.withResolvers();
  const stop = new AbortController();
  let starts = 0;
  const pool = createGoalWorkerPool('first', {
    start() {
      starts++;
      if (starts > 1) queueMicrotask(() => stop.abort());
      ready.resolve();
      return mockGuest('setInterval(()=>{},1000)');
    }
  });
  const controller = new AbortController();
  const running = pool({ ...request, signal: controller.signal }, validateResult);
  await ready.promise;
  try {
    assert.equal(await pool(next, validateResult), undefined);
    assert.equal(starts, 1);
  } finally {
    controller.abort();
  }
  await assert.rejects(running, /cancelled/);
  await assert.rejects(pool({ ...next, signal: stop.signal }, validateResult), /cancelled/);
  assert.equal(starts, 2);
});

test('outgoing prompt and source screening includes the coordinator’s configured credentials', async t => {
  const { root, request } = await fixture(t);
  const { inspectDispatch } = await import('../lib/goal-worker.mjs');
  const value = 'fixture-' + (await import('node:crypto')).randomUUID();
  await writeFile(join(root, 'connections.private.json'), JSON.stringify({ provider: { credential: value } }));
  const tree = await packTree(request.directory);
  await inspectDispatch(tree, request.prompt, root);
  await assert.rejects(inspectDispatch(tree, request.prompt + ' ' + value, root));
  tree.entries[0].text = value;
  await assert.rejects(inspectDispatch(tree, request.prompt, root));
});

test('capacity starts from valid configuration, exposes only counts and fails closed on malformed settings', () => {
  const keys = ['PEYTON_GOAL_WORKERS', 'PEYTON_ELASTIC'];
  const saved = keys.map(k => process.env[k]);
  try {
    process.env.PEYTON_GOAL_WORKERS = 'first,second';
    process.env.PEYTON_ELASTIC = '1';
    assert.deepEqual(goalWorkerStatus(), { configured: 2, active: 0, available: 2, cooling: 0 });
    for (const name of ['', 'first,FIRST', 'guest.example', 'unknown@x']) {
      process.env.PEYTON_GOAL_WORKERS = name;
      assert.deepEqual(goalWorkerStatus(), { configured: 0, active: 0, available: 0, cooling: 0 });
    }
    process.env.PEYTON_GOAL_WORKERS = 'first';
    process.env.PEYTON_ELASTIC = 'yes';
    assert.equal(goalWorkerStatus().configured, 0);
  } finally {
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  }
});

test('broker choice is constrained to screened idle hosts, skips stale releases before sending and quarantines a lost turn', async t => {
  const { request } = await fixture(t);
  const allocations = [],
    hosts = [],
    states = [],
    released = [];
  let now = 0;
  const pool = createGoalWorkerPool('first,second,third', {
    now: () => now,
    allocate: async candidates => {
      allocations.push(candidates);
      const host = candidates.includes('second') ? 'second' : candidates[0];
      return { host, cold: true, release: ok => released.push([host, ok]) };
    },
    start(_, args) {
      const host = args.at(-2);
      hosts.push(host);
      if (host === 'second') return spawn(process.execPath, ['-e', 'console.log(JSON.stringify({ready:"stale"}))']);
      return mockGuest('process.exit(1)');
    }
  });
  request.onRemote = active => states.push([active, pool.status().active]);
  await assert.rejects(pool(request, validateResult), /invalid response/);
  assert.deepEqual(allocations, [
    ['first', 'second', 'third'],
    ['first', 'third']
  ]);
  assert.deepEqual(hosts, ['second', 'first']);
  assert.deepEqual(states, [
    [true, 1],
    [false, 0]
  ]);
  assert.deepEqual(released, [
    ['second', true],
    ['first', false]
  ]);
  assert.deepEqual(pool.status(), { configured: 3, active: 0, available: 1, cooling: 2 });
  now = 60000;
  assert.equal(pool.status().available, 2);
  now = 33 * 60000;
  assert.equal(pool.status().available, 3);
});

test('a guest outside the offered set never receives a prompt and cannot enable remote concurrency', async t => {
  const { request } = await fixture(t);
  const attempts = [];
  const pool = createGoalWorkerPool('first', {
    allocate: async () => ({ host: 'other', release: clean => attempts.push(clean) }),
    start() {
      attempts.push('ssh');
    }
  });
  request.onRemote = () => attempts.push('remote');
  assert.equal(await pool(request, validateResult), undefined);
  assert.deepEqual(attempts, [true]);
});

test('unreachable SSH hosts back off independently and re-enter rotation after cooldown', async t => {
  const { request } = await fixture(t);
  let now = 0;
  const hosts = [];
  const pool = createGoalWorkerPool('first,second', {
    now: () => now,
    start(_, args) {
      hosts.push(args.at(-2));
      return spawn('/unavailable/ssh', []);
    }
  });
  for (const ms of [0, 59, 60, 120, 180]) {
    now = ms * 1000;
    assert.equal(await pool(request, validateResult), undefined);
  }
  assert.deepEqual(hosts, ['first', 'second', 'first', 'second', 'first', 'second']);
  assert.equal(pool.status().cooling, 2);
});

test('a disconnected broker blocks commitment and a throwing dispatch callback cannot replay a turn', async t => {
  const { request } = await fixture(t);
  const attempts = [];
  const pool = createGoalWorkerPool('first,second,third', {
    allocate: async ([host]) => ({
      host,
      cold: false,
      connected: () => host !== 'first',
      release: clean => attempts.push([host, clean])
    }),
    start() {
      return mockGuest('process.exit(1)');
    }
  });
  request.onRemote = active => {
    attempts.push(active);
    if (active) throw Error('aborted callback');
  };
  await assert.rejects(pool(request, validateResult), /invalid response/);
  assert.deepEqual(attempts, [['first', true], true, ['second', false], false]);
});

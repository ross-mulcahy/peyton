import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createStore } from '../lib/store.mjs';
import { createGoalDeployments } from '../lib/goal-deployment.mjs';
import { scanFolder, treeFingerprint } from '../lib/ticket-workspace.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

async function fixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-deployment-');
  const dataDir = join(dir, 'data');
  const goalRoot = join(dir, 'builds');
  const store = createStore(dataDir);
  const app = { store, goalRoot, autopilot: { status: id => store.get('local_settings', 'autopilot:' + id) } };
  let host = createGoalDeployments(app);
  let live;
  const shutdown = async () => {
    if (live) return live.close();
    if (!host) return;
    await host.close();
    store.close();
    host = null;
  };
  cleanup.defer(shutdown);
  async function add(id = 'p') {
    const path = join(goalRoot, id, 'Build');
    await mkdir(join(path, 'web', 'sub'), { recursive: true });
    await writeFile(join(path, 'web', 'index.html'), '<main>' + id + '</main>');
    await writeFile(join(path, 'web', 'sub', 'file 1.js'), 'const n = 1;');
    await writeFile(join(path, 'web', 'unsupported.py'), '# excluded');
    await writeFile(join(path, 'outside.json'), '{}');
    const hash = treeFingerprint(await scanFolder(path, { goal: true }));
    store.put('projects', { id, workspace: 'personal', name: id, goalProject: true, goalWeb: true, autonomy: 'L3' });
    store.put('local_settings', {
      id: 'autopilot:' + id,
      projectId: id,
      runId: 'mission-' + id,
      status: 'finished',
      ticketIds: [],
      delivery: {
        path,
        hash,
        receipts: [{ ticketId: 'final', tree: hash }],
        viewports: ['desktop', 'mobile'],
        tests: { status: 'observed', count: 1 }
      }
    });
    return path;
  }
  const path = await add();
  const restart = async () => {
    await host.close();
    host = createGoalDeployments(app);
    await host.start();
  };
  const boot = async () => {
    const { createApp } = await import('../server.mjs');
    await shutdown();
    live = createApp({
      dataDir,
      goalRoot,
      connectionOptions: { env: {} },
      checkCodex: async () => ({ available: false })
    });
    live.server.listen(0, '127.0.0.1');
    await once(live.server, 'listening');
    return live;
  };
  return {
    get host() {
      return host;
    },
    app,
    store,
    path,
    add,
    restart,
    boot
  };
}

async function request(url, path = '/', headers = {}, method = 'GET') {
  const { hostname, port } = new URL(url);
  assert.equal(hostname, '127.0.0.1');
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path, method, headers, agent: false, timeout: 3000 }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () =>
        resolve({ code: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() })
      );
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Local response timed out.')));
    req.on('error', reject);
    req.end();
  });
}

test('each local origin serves only frozen verified web files and rejects unexpected host, method, origin, paths and workers', async t => {
  const f = await fixture(t);
  await f.add('other');
  await f.host.start();
  assert.equal(f.host.status('p'), null, 'older deliveries without a reservation never launch on startup');
  assert.equal((await f.host.deploy('p', 'work')).status, 'blocked');
  const [site, duplicate, other] = await Promise.all(['p', 'p', 'other'].map(id => f.host.deploy(id, 'personal')));
  assert.equal(site.status, 'online', site.reason);
  assert.deepEqual(site, duplicate);
  assert.notEqual(other.url, site.url);
  assert.deepEqual(f.host.status('p'), site);
  const { url } = site;
  const page = await request(url);
  assert.equal(page.text, '<main>p</main>');
  assert.equal((await request(other.url)).text, '<main>other</main>');
  assert.equal(page.headers['cache-control'], 'no-store');
  for (const policy of [
    "connect-src 'self'",
    "default-src 'none'",
    "worker-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'"
  ])
    assert.ok(page.headers['content-security-policy'].includes(policy));
  assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(page.headers['access-control-allow-origin'], undefined);
  await writeFile(join(f.path, 'web', 'sub', 'file 1.js'), 'unverified');
  assert.equal((await request(url, '/sub/file%201.js?cache=off')).text, 'const n = 1;');
  assert.equal((await request(url, '/', {}, 'HEAD')).text, '');
  for (const path of [
    '/../index.html',
    '/%2E%2e/index.html',
    '/%',
    '//index.html',
    '/sub%2ffile%201.js',
    '/outside.json',
    '/api/state',
    '/unsupported.py',
    'http://example.invalid/'
  ])
    assert.equal((await request(url, path)).code, 404, path);
  for (const headers of [
    { host: 'localhost:' + new URL(url).port },
    { host: 'example.invalid' },
    { origin: new URL(other.url).origin },
    { 'sec-fetch-site': 'cross-site' },
    { 'service-worker': 'script' },
    { 'sec-fetch-dest': 'serviceworker' }
  ])
    assert.equal((await request(url, '/', headers)).code, 403);
  assert.equal((await request(url, '/', {}, 'POST')).code, 405);
  f.store.put('projects', { ...f.store.get('projects', 'p'), deletedAt: new Date().toISOString() });
  assert.equal((await request(url)).code, 503);
  assert.equal(f.host.status('p'), null);
});

test('restart binds the recorded address only after revalidating the whole delivery', async t => {
  const f = await fixture(t);
  const site = await f.host.deploy('p', 'personal');
  assert.equal(site.status, 'online', site.reason);
  await f.restart();
  assert.deepEqual(f.host.status('p'), site);
  await writeFile(join(f.path, 'outside.json'), 'modified');
  await f.restart();
  assert.equal(f.host.status('p').status, 'blocked');
  assert.equal(f.host.status('p').url, undefined);
  await assert.rejects(request(site.url), { code: 'ECONNREFUSED' });
  await writeFile(join(f.path, 'outside.json'), '{}');
  assert.deepEqual(await f.host.deploy('p', 'personal'), site);
  await rename(f.path, f.path + '-moved');
  await f.restart();
  assert.match(f.host.status('p').reason, /missing/);
  await rename(f.path + '-moved', f.path);
  assert.deepEqual(await f.host.deploy('p', 'personal'), site);
});

test('a busy port never advertises the wrong application or silently replaces the saved origin', async t => {
  const f = await fixture(t);
  const site = await f.host.deploy('p', 'personal');
  assert.equal(site.status, 'online', site.reason);
  await f.host.close();
  const blocker = http.createServer();
  t.after(() => blocker.close());
  blocker.listen(+new URL(site.url).port, '127.0.0.1');
  await once(blocker, 'listening');
  await f.restart();
  const held = f.host.status('p');
  assert.equal(held.url, undefined);
  assert.equal(held.status, 'blocked');
  assert.match(held.reason, /port is busy/);
  await new Promise(resolve => blocker.close(resolve));
  await t.waitFor(() => assert.deepEqual(f.host.status('p'), site), { timeout: 10000 });
  assert.equal((await request(site.url)).code, 200);
});

test('app startup restores registered sites from disk and shutdown releases their ports', async t => {
  const f = await fixture(t);
  const site = await f.host.deploy('p', 'personal');
  assert.equal(site.status, 'online', site.reason);
  await f.boot();
  await t.waitFor(async () => assert.equal((await request(site.url)).text, '<main>p</main>'), { timeout: 10000 });
  t.after(() => assert.rejects(request(site.url), { code: 'ECONNREFUSED' }));
});

test('Stop persists across host restart while preserving the original origin for an explicit start', async t => {
  const f = await fixture(t);
  const site = await f.host.deploy('p', 'personal');
  assert.equal(site.status, 'online', site.reason);
  assert.equal((await f.host.stop('p', 'work')).status, 'blocked');
  assert.equal((await request(site.url)).code, 200);
  assert.equal((await f.host.stop('p', 'personal')).status, 'offline');
  await f.restart();
  assert.equal(f.host.status('p'), null);
  await assert.rejects(request(site.url), { code: 'ECONNREFUSED' });
  assert.deepEqual(await f.host.deploy('p', 'personal'), site);
});

test('public deployment needs a fresh verified opt-in, scans only the public assets and checks the live receipt', async t => {
  const { publishCloud, cloudTarget } = await import('../lib/goal-cloud.mjs');
  const { readFile, readdir } = await import('node:fs/promises');
  const input = { product: 'cloud', cloudTeam: 'test-team' };
  assert.equal(cloudTarget({ goal: 'publish me' }, 'personal', null), null);
  assert.throws(() => cloudTarget(input, 'work', null));
  assert.throws(() => cloudTarget(input, 'personal', {}));
  for (const cloudTeam of ['--option', 'a.com', '', 42])
    assert.throws(() => cloudTarget({ ...input, cloudTeam }, 'personal', null));
  const { store, path, app, host, restart, boot } = await fixture(t);
  await rename(join(path, 'web/sub/file 1.js'), join(path, 'web/sub/file1.js'));
  const hash = treeFingerprint(await scanFolder(path, { goal: true }));
  const project = { ...store.get('projects', 'p'), goalCloud: true, goalApi: true, cloudTeam: input.cloudTeam };
  store.put('projects', project);
  const old = app.autopilot.status('p');
  const delivery = { ...old.delivery, hash, receipts: [{ ticketId: 'final', tree: hash }] };
  const mission = { ...old, delivery, goalRunId: 'scope', cloud: { status: 'publishing' } };
  store.put('local_settings', mission);
  const signal = new AbortController().signal;
  const url = 'https://example.space.fast/';
  let attempts = 0,
    probes = 0;
  const publish = async (folder, team, signal, current) => {
    attempts++;
    assert.equal(team, input.cloudTeam);
    assert.ok(current());
    assert.deepEqual((await readdir(folder)).sort(), ['handler.js', 'sf.jsonc']);
    const source = await readFile(join(folder, 'handler.js'), 'utf8');
    assert.doesNotMatch(source, /outside.json|unsupported.py/);
    const worker = (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
    assert.equal(await (await worker.fetch(new Request(url), {})).text(), '<main>p</main>');
    return {
      space: { id: 's', liveUrl: url },
      version: { id: 'v' },
      activation: { outcome: 'activated' },
      audience: { message: 'Public' },
      access: { url: 'private' }
    };
  };
  const probe = async (target, release, index) => {
    assert.equal(target, url);
    assert.equal(release, hash);
    assert.equal(index.toString(), '<main>p</main>');
    probes++;
  };
  const run = (send = publish) => publishCloud(app, project, delivery, signal, send, probe);
  const result = await run();
  assert.equal(result.status, 'live', result.reason);
  assert.equal(result.hash, hash);
  assert.equal(result.audience, 'Public');
  assert.ok(!JSON.stringify(result).includes('private'));
  const blocked = await run(async () => {
    throw Error('private');
  });
  assert.equal(blocked.status, 'blocked');
  assert.ok(!JSON.stringify(blocked).includes('private'));
  assert.equal(
    (
      await run(async () => ({
        space: { id: 's', liveUrl: url },
        version: { id: 'v' },
        activation: { outcome: 'unpromoted' }
      }))
    ).status,
    'blocked'
  );
  assert.equal(probes, 1);
  const site = await host.deploy('p', 'personal');
  const headers = { 'X-Workspace': 'a'.repeat(64), 'Content-Type': 'application/json' };
  const response = await fetch(site.url + 'api/state', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ revision: 0, data: { ok: true } })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await (await fetch(site.url + 'api/state', { headers })).json(), {
    revision: 1,
    data: { ok: true }
  });
  await restart();
  assert.equal((await (await fetch(site.url + 'api/state', { headers })).json()).revision, 0);
  await writeFile(join(path, 'web/index.html'), 'changed');
  assert.equal((await run()).status, 'blocked');
  assert.equal(attempts, 1);
  const live = await boot();
  assert.equal(live.store.get('local_settings', 'autopilot:p').cloud.status, 'blocked');
});

test('public probe requires exact release bytes, a matching worker, isolated persistence and stale-write refusal', async () => {
  const { probeCloud } = await import('../lib/goal-cloud.mjs');
  const { cloudHandler } = await import('../lib/goal-cloud-api.mjs');
  const url = 'https://demo.space.fast/',
    index = Buffer.from('demo'),
    signal = new AbortController().signal;
  const handler = cloudHandler(null, 'release');
  const visited = [];
  const request = async (target, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(target.origin, new URL(url).origin);
    visited.push(target.pathname);
    if (target.pathname === '/') return new Response(index);
    return handler(new Request(target, options));
  };
  const probe = (send = request) => probeCloud(url, 'release', index, signal, send);
  await probe();
  assert.deepEqual(visited, ['/', '/api/health', '/api/state', '/api/state', '/api/state']);
  await assert.rejects(probeCloud('https://demo.space.fast.example.net', 'release', index, signal, request), /address/);
  await assert.rejects(probeCloud(url, 'stale', index, signal, request), /version/);
  await assert.rejects(probeCloud(url, 'release', Buffer.from('different'), signal, request), /version/);
  await assert.rejects(
    probe(async (...args) => {
      const response = await request(...args);
      return response.status === 409 ? Response.json({ revision: 2 }) : response;
    }),
    /storage/
  );
});

test('cloud staging rejects non-public and oversized assets before building a worker', async t => {
  const { cloudBundle } = await import('../lib/goal-cloud.mjs');
  for (const name of [
    '/credentials.json',
    '/a/../secret.js',
    '/node_modules/a.js',
    '/.env.json',
    '/package.json',
    '/app.test.js',
    '/large.js'
  ]) {
    const { dir } = await temporaryWorkspace(t, 'peyton-assets-');
    await assert.rejects(
      cloudBundle(new Map([[name, { body: Buffer.alloc(name === '/large.js' ? 524289 : 1) }]]), 'f'.repeat(64), dir),
      /asset/
    );
  }
});

test('public HTML accepts a single provider SDK at the opening head and no other transformations', async () => {
  const { matchesPublicIndex } = await import('../lib/goal-cloud.mjs');
  const tag = '<script defer src="/__spacefast/sdk.js?v=' + 'b'.repeat(64) + '" data-spacefast-sdk="v1"></script>';
  const expected = Buffer.from('<html><head><title>Demo €</title></head></html>');
  const render = insert => Buffer.from(expected.toString().replace('<head>', '<head>' + insert));
  assert.equal(matchesPublicIndex(render(tag), expected), true);
  for (const edited of [
    render(tag + tag),
    render(tag + ' '),
    render(tag.replace('v1', 'v2')),
    render(tag.replace('src="/', 'src="https://invalid.example/')),
    render(tag.replace('defer', 'async')),
    Buffer.concat([expected, Buffer.from(tag)]),
    render(tag).subarray(0, -1)
  ])
    assert.equal(matchesPublicIndex(edited, expected), false);
});

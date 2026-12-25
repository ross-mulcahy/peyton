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
  };
  return {
    get host() {
      return host;
    },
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

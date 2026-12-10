import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { unsafeProjectFolder } from '../lib/folder-access.mjs';
import { suspendRestoredAuthority } from '../lib/backups.mjs';
import { sandboxPolicy, nativeTempDirFrom } from '../lib/verification.mjs';
import { withoutCredentials } from '../lib/child-env.mjs';
import { isSensitivePath } from '../lib/sensitive-paths.mjs';
import { acquireServerLock } from '../lib/server/lock.mjs';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-security-')));
  const project = join(dir, 'project');
  await mkdir(project);
  const dataDir = join(dir, 'data');
  const app = createApp({
    dataDir,
    checkCodex: async () => ({ available: true }),
    connectionOptions: { env: {} },
    workers: { codex: async () => ({ outcome: 'completed', summary: 'ok', deliverables: [], questions: [] }) }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const { csrf } = await (await fetch(base + '/api/state')).json();
  const post = async (route, body) => {
    const r = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    return { status: r.status, data: await r.json() };
  };
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { app, dir, project, dataDir, post };
}

test('project folders refuse the whole Mac, the home folder, private home folders and Peyton itself', () => {
  const home = '/Users/owner',
    protectedFolders = ['/Users/owner/Projects/peyton', '/Users/owner/Projects/peyton/data'];
  for (const path of [
    '/',
    '/Users',
    '/System',
    '/Volumes',
    home,
    `${home}/Documents`,
    `${home}/Library/Mobile Documents/x`,
    `${home}/.ssh`,
    `${home}/.config/gh`,
    '/Users/owner/Projects/peyton',
    '/Users/owner/Projects/peyton/data/runs',
    '/Users/owner/Projects',
    '/Users/owner/work/.git'
  ])
    assert.notEqual(unsafeProjectFolder(path, { home, protectedFolders }), '', path);
  for (const path of [
    `${home}/Documents/client-site`,
    `${home}/Projects/mail-app`,
    '/Volumes/External/project',
    `${home}/Desktop/prototype`
  ])
    assert.equal(unsafeProjectFolder(path, { home, protectedFolders }), '', path);
});

test('the API rejects a project folder that contains Peyton’s workspace data', async t => {
  const f = await fixture(t);
  const inside = await f.post('/api/projects', {
    name: 'Too broad',
    workspace: 'work',
    path: f.dir,
    folderAccess: 'read-write'
  });
  assert.equal(inside.status, 400);
  assert.match(inside.data.error, /Peyton’s own source or workspace data/);
  const root = await f.post('/api/projects', {
    name: 'Whole Mac',
    workspace: 'work',
    path: '/',
    folderAccess: 'read-write'
  });
  assert.equal(root.status, 400);
  const ok = await f.post('/api/projects', {
    name: 'Dedicated',
    workspace: 'work',
    path: f.project,
    folderAccess: 'read-write'
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.folderAccess.mode, 'read-write');
});

test('restoring a backup turns off folder writes, test profiles and project permissions until re-approved', () => {
  const at = '2026-12-08T00:00:00.000Z';
  const project = {
    id: 'p',
    path: '/x',
    folderAccess: { mode: 'read-write', path: '/x', grantedAt: 'earlier' },
    testProfile: { version: 1, enabled: true, commands: [] },
    permissions: [
      { id: 'a', status: 'approved' },
      { id: 'b', status: 'revoked', revokedAt: 'earlier' }
    ]
  };
  const changed = suspendRestoredAuthority(project, at);
  assert.deepEqual(changed, ['folder write access', 'automated test profile', '1 project permission']);
  assert.deepEqual(project.folderAccess, { mode: 'read-only', path: '/x', grantedAt: at });
  assert.equal(project.testProfile.enabled, false);
  assert.equal(project.permissions[0].status, 'revoked');
  assert.equal(project.permissions[0].revokedAt, at);
  assert.equal(project.permissions[1].revokedAt, 'earlier');
  assert.deepEqual(suspendRestoredAuthority({ id: 'q', path: '' }, at), []);
});

test('test command sandbox denies credential stores and Peyton’s workspace while allowing its output', () => {
  const policy = sandboxPolicy('/Users/owner/app', '/Users/owner/app/.peyton-test-output/1', {
    home: '/Users/owner',
    workspace: '/Users/owner/peyton/data'
  });
  for (const denied of [
    '/Users/owner/.ssh',
    '/Users/owner/Library/Keychains',
    '/Users/owner/Library/Application Support/Google/Chrome',
    '/Users/owner/peyton/data'
  ])
    assert.ok(policy.includes(`(subpath ${JSON.stringify(denied)})`), denied);
  assert.ok(
    policy.indexOf('(deny file-read*') <
      policy.indexOf('(allow file-read* (subpath "/Users/owner/app/.peyton-test-output/1"))')
  );
  assert.match(policy, /\(deny network\*\)$/);
});

test('child environments drop credentials but keep ordinary settings', () => {
  const env = withoutCredentials(
    {
      PATH: '/bin',
      HOME: '/h',
      LANG: 'en',
      GITHUB_TOKEN: 'x',
      AWS_ACCESS_KEY_ID: 'x',
      NPM_CONFIG_TOKEN: 'x',
      ANTHROPIC_API_KEY: 'x',
      OPENAI_API_KEY: 'x',
      SSH_AUTH_SOCK: 'x',
      MY_SERVICE_PASSWORD: 'x',
      HTTPS_PROXY: 'http://proxy'
    },
    { HOME: '/sandbox' }
  );
  assert.deepEqual(env, { PATH: '/bin', HOME: '/sandbox', LANG: 'en', HTTPS_PROXY: 'http://proxy' });
});

test('one sensitive-path list covers keys, credentials and agent configuration', () => {
  for (const path of [
    '.env',
    'config/.env.local',
    'certs/server.pem',
    '.ssh/id',
    '.agents/x',
    'a/.git/config',
    'connections.private.json'
  ])
    assert.equal(isSensitivePath(path), true, path);
  assert.equal(isSensitivePath('src/app.js'), false);
  assert.equal(isSensitivePath('node_modules/x/index.js'), false);
  assert.equal(isSensitivePath('node_modules/x/index.js', { extra: /^node_modules$/ }), true);
});

test('an empty lock left by a crash is treated as stale once it is a few seconds old', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = join(dir, '.server.lock');
  await writeFile(lock, '');
  assert.throws(() => acquireServerLock(dir), /Cannot read the server lock/);
  const { utimesSync } = await import('node:fs');
  const old = new Date(Date.now() - 60000);
  utimesSync(lock, old, old);
  assert.equal(acquireServerLock(dir), lock);
});

test('native smoke sandbox adds write access to the per-user temp dir only, keeping network and private paths denied', () => {
  const root = '/Users/owner/app',
    output = '/Users/owner/app/.peyton-test-output/1',
    temp = '/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T';
  const options = { home: '/Users/owner', workspace: '/Users/owner/peyton/data' };
  const plain = sandboxPolicy(root, output, options);
  const native = sandboxPolicy(root, output, { ...options, nativeTempDir: temp + '/' });
  assert.ok(!plain.includes('/private/var/folders'));
  // The only difference is one extra writable subpath inside the existing write allow-list.
  assert.equal(
    native,
    plain.replace('(literal "/dev/null"))', `(literal "/dev/null") (subpath ${JSON.stringify(temp)}))`)
  );
  assert.match(native, /\(deny network\*\)$/);
  assert.equal((native.match(/\(allow network/g) ?? []).length, 0);
  assert.equal((native.match(/\(allow file-write\*/g) ?? []).length, 1);
  for (const denied of ['/Users/owner/.ssh', '/Users/owner/Library/Keychains', '/Users/owner/peyton/data'])
    assert.ok(native.includes(`(subpath ${JSON.stringify(denied)})`), denied);
  // Anything that is not a realpath'd per-user temp dir is ignored, so the policy is unchanged.
  for (const bad of [
    '/',
    '/private/var/folders',
    '/private/var/folders/zz',
    '/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000',
    '/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/C',
    '/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T',
    '/private/var/folders/zz/../../../Users/owner/T',
    '/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/../../..',
    '/Users/owner/T',
    'relative/T'
  ]) {
    assert.equal(nativeTempDirFrom(bad), '', bad);
    assert.equal(sandboxPolicy(root, output, { ...options, nativeTempDir: bad }), plain, bad);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { goalTestProfile } from '../lib/verification.mjs';
import { createApp } from '../server.mjs';
import { initializeWorkRoot, workData } from '../lib/server/work-profile.mjs';

const temporary = t => temporaryWorkspace(t, 'peyton-work-profile-');

async function start(root) {
  const app = createApp({
    workRoot: root,
    checkCodex: async () => assert.fail('Unexpected Codex probe'),
    getModels: async () => assert.fail('Unexpected Codex model probe'),
    connectionOptions: {
      env: { ANTHROPIC_API_KEY: 'synthetic-personal', ANTHROPIC_MODEL: 'claude-test' },
      fetchImpl: async () => assert.fail('Unexpected provider request')
    }
  });
  await new Promise((resolve, reject) => app.server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const token = (await readFile(join(root, 'access-token'), 'utf8')).trim();
  const authorization = 'Bearer ' + token;
  const get = (path, headers = { authorization }) => fetch(base + path, { headers });
  const state = await (await get('/api/state')).json();
  assert.ok(state.csrf, state.error);
  const post = (path, body = {}, method = 'POST') =>
    fetch(base + path, {
      method,
      headers: { authorization, 'Content-Type': 'application/json', 'X-Peyton-Token': state.csrf },
      body: JSON.stringify(body)
    });
  return { app, base, token, get, state, post };
}

test('Work requires private explicit initialization and rejects a missing, reused or unmarked database', async t => {
  const { dir: root } = await temporary(t);
  assert.throws(() => createApp({ workRoot: root }));
  initializeWorkRoot(root);
  assert.throws(() => initializeWorkRoot(root));
  const data = workData(root);
  assert.throws(() => createApp({ dataDir: data }), /work-instance/);
  await chmod(data, 0o755);
  assert.throws(() => workData(root), /private/);
  await chmod(data, 0o700);
  const { dir: other } = await temporary(t);
  initializeWorkRoot(other);
  const db = join(data, 'peyton.sqlite');
  await rename(db, db + '.saved');
  assert.throws(() => createApp({ workRoot: root }), /ENOENT/);
  await rename(join(other, 'data', 'peyton.sqlite'), db);
  assert.throws(() => workData(root), /private/);
});

test('Work authenticates the page, state and events, checks origin and CSRF, rotates on restart and keeps its records', async t => {
  const { dir: root } = await temporary(t);
  initializeWorkRoot(root);
  const { app, base, token, get, state, post } = await start(root);
  try {
    assert.equal((await stat(join(root, 'access-token'))).mode & 0o777, 0o600);
    assert.deepEqual(state.workProfile, {
      workspace: 'work',
      providers: ['anthropic'],
      projectRoot: join(root, 'projects')
    });
    assert.deepEqual(state.providerPolicies, { work: ['anthropic'] });
    assert.deepEqual(Object.keys(state.reviewSettingsByWorkspace), ['work']);
    assert.deepEqual(Object.keys(state.connections.context7.spaces), ['work']);
    assert.equal(state.connections.anthropic.configured, false);
    assert.equal(state.connections.codex.available, false);
    assert.equal(state.icloud.available, false);
    assert.deepEqual(state.backups, []);
    assert.equal(JSON.stringify(state).includes(token), false);
    for (const path of ['/', '/api/state', '/api/events', '/api/build', '/api/state?token=' + token]) {
      const res = await get(path, {});
      assert.equal(res.status, 401);
      assert.match(res.headers.get('www-authenticate'), /^Basic /);
    }
    const authorization = 'Basic ' + Buffer.from('work:' + token).toString('base64');
    assert.equal((await get('/', { authorization })).status, 200);
    assert.equal((await get('/api/state', { authorization })).status, 200);
    assert.equal(
      (await get('/api/state', { authorization, origin: 'http://localhost:' + app.server.address().port })).status,
      403
    );
    assert.equal((await get('/api/state', { authorization, 'sec-fetch-site': 'same-site' })).status, 403);
    const events = await get('/api/events', { authorization });
    assert.equal(events.status, 200);
    await events.body.cancel();
    const res = await fetch(base + '/api/projects', {
      method: 'POST',
      headers: { authorization, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(res.status, 403);
    const saved = await post('/api/projects', { workspace: 'work', name: 'Control Deck' });
    assert.equal(saved.status, 200);
    assert.throws(() => createApp({ workRoot: root }), /already running/);
    assert.equal((await get('/api/state')).status, 200);
  } finally {
    await app.close();
  }
  const next = await start(root);
  try {
    assert.notEqual(next.token, token);
    assert.equal((await next.get('/api/state', { authorization: 'Bearer ' + token })).status, 401);
    assert.deepEqual(
      next.state.projects.map(item => item.name),
      ['Control Deck']
    );
    const diagnostics = await readFile(join(root, 'data', 'diagnostics', 'peyton.jsonl'), 'utf8');
    assert.equal(diagnostics.includes(token), false);
  } finally {
    await next.app.close();
  }
});

test('Work rejects external transfers, alternate providers, other Spaces and project paths outside its private root', async t => {
  const { dir: root, cleanup } = await temporary(t);
  initializeWorkRoot(root);
  const { app, get, post } = await start(root);
  cleanup.defer(() => app.close());
  for (const path of [
    '/api/icloud',
    '/api/export',
    '/api/diagnostics/download',
    '/api/usage/personal',
    '/api/backups',
    '/api/desktop/status'
  ])
    assert.equal((await get(path)).status, 403, path);
  for (const path of [
    '/api/provider-policies',
    '/api/connections/openrouter',
    '/api/connections/context7',
    '/api/connections/codex/check',
    '/api/icloud',
    '/api/context7/policies',
    '/api/backups/preview',
    '/api/goals',
    '/api/goals/a/deployment',
    '/api/projects/a/source-control',
    '/api/projects/a/permissions',
    '/api/projects/a/documentation',
    '/api/projects/a/integration',
    '/api/benchmarks',
    '/api/unknown'
  ])
    assert.equal((await post(path)).status, 403, path);
  const path = join(root, 'projects', 'Rackbook');
  await mkdir(path);
  const link = join(root, 'projects', 'escape');
  await symlink(join(root, 'data'), link);
  for (const invalid of [link, root, join(root, 'data'), join(root, 'projects')]) {
    for (const route of ['/api/projects', '/api/adoption/inspect', '/api/adoption'])
      assert.equal((await post(route, { name: 'Other', workspace: 'work', path: invalid })).status, 403);
  }
  assert.equal((await post('/api/projects', { workspace: 'personal', name: 'Private' })).status, 403);
  assert.equal(
    (await post('/api/projects', { workspace: 'work', name: 'Other', testProfile: { enabled: true } })).status,
    403
  );
  const project = await (
    await post('/api/projects', { workspace: 'work', name: 'Rackbook', path, folderAccess: 'read-write' })
  ).json();
  assert.equal(project.path, path);
  assert.equal((await post('/api/projects/' + project.id, { path: link, name: 'Other' }, 'PATCH')).status, 403);
  const ticket = { projectId: project.id, title: 'Read me', requirements: 'Review a file', acceptance: 'Summarize it' };
  assert.equal((await post('/api/tickets', { ...ticket, provider: 'codex' })).status, 403);
  const saved = await (await post('/api/tickets', ticket)).json();
  assert.equal(saved.provider, 'anthropic');
  assert.equal((await post('/api/queue', { ticketId: saved.id, provider: 'openrouter' })).status, 403);
  assert.equal((await post('/api/review/settings', { provider: 'deepseek', workspace: 'work' })).status, 403);
  assert.equal((await post('/api/review/settings', { provider: 'anthropic', workspace: 'personal' })).status, 403);
  assert.equal(
    (await post('/api/connections/anthropic', { model: 'claude-example', apiKey: 'synthetic-work', enabled: true }))
      .status,
    200
  );
  const latest = await (await get('/api/state')).json();
  assert.equal(latest.connections.anthropic.configured, true);
  assert.equal(JSON.stringify(latest).includes('synthetic-work'), false);
});

test('adopted Work projects retain ticket isolation and support only bounded host test profiles', async t => {
  const { dir: root } = await temporary(t);
  initializeWorkRoot(root);
  const path = join(root, 'projects', 'Control Deck');
  await mkdir(path);
  await writeFile(join(path, 'status.mjs'), 'export const up = true;\n');
  const { app, post } = await start(root);
  try {
    const target = { workspace: 'work', path };
    const inspected = await (await post('/api/adoption/inspect', target)).json();
    assert.ok(inspected.fingerprint, inspected.error);
    const adopted = await (await post('/api/adoption', { ...target, fingerprint: inspected.fingerprint })).json();
    assert.equal(adopted.isolation, 'ticket');
    assert.equal(adopted.folderAccess.mode, 'read-only');
    assert.equal(
      (await post('/api/projects/' + adopted.id, { name: adopted.name, isolation: 'shared' }, 'PATCH')).status,
      409
    );
    const edit = testProfile =>
      post(
        '/api/projects/' + adopted.id,
        { ...target, name: 'Control Deck', isolation: 'ticket', folderAccess: 'read-write', testProfile },
        'PATCH'
      );
    const command = argv => ({ name: 'Suite', kind: 'test', argv });
    const label = { version: 1, commands: [command(['node', '--test']), command(['python3', '-m', 'unittest'])] };
    const accepted = await (await edit(label)).json();
    assert.equal(accepted.isolation, 'ticket');
    assert.deepEqual(
      accepted.testProfile.commands.map(c => c.argv),
      ['node', 'python'].map(runtime => goalTestProfile(runtime).commands[0].argv)
    );
    for (const profile of [
      { ...label, commands: [command(['node', 'other.mjs'])] },
      { ...label, commands: [command(['node', '--test', 'extra.mjs'])] },
      { ...label, commands: [command(['python3', '-m', 'unittest', 'other'])] },
      { ...label, commands: [{ ...label.commands[0], kind: 'build' }] },
      { ...label, commands: [{ ...label.commands[0], timeoutSeconds: 181 }] },
      { ...label, regression: command(['other']) },
      { ...label, native: { executable: 'other' } },
      { ...label, browser: { url: 'https://example.invalid' } }
    ])
      assert.equal((await edit(profile)).status, 403);
    assert.deepEqual(app.store.get('projects', adopted.id).testProfile, accepted.testProfile);
    assert.equal((await post('/api/runs', { type: 'verification', appConnector: {} })).status, 403);
  } finally {
    await app.close();
  }
  const restarted = await start(root);
  try {
    assert.equal(restarted.state.projects[0].testProfile.commands.length, 2);
  } finally {
    await restarted.app.close();
  }
});

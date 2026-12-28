import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { startDesktopServer } from '../scripts/desktop-server.mjs';
import { createStore } from '../lib/store.mjs';
async function port() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
test('desktop service requires explicit external data and preserves existing history across restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-desktop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const project = store.put('projects', {
    id: 'existing-project',
    name: 'Existing history',
    workspace: 'personal',
    brief: 'Keep this project',
    path: '',
    context: {},
    decisions: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const ticket = store.newTicket(project, {
    title: 'Existing ticket',
    requirements: 'Preserve me',
    phases: ['Research']
  });
  store.put('local_settings', { id: 'retained-setting', marker: 'preserve' });
  store.close();
  const listenPort = await port();
  const app = await startDesktopServer({
    dataDir: dir,
    port: listenPort,
    checkCodex: async () => ({ available: false }),
    connectionOptions: { env: {} }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${listenPort}/api/desktop/status`);
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.equal(status.app, 'peyton');
    assert.equal(status.dataDirectory, await realpath(dir));
    assert.equal(status.pid, process.pid);
    assert.equal(status.active, false);
    assert.equal(app.store.get('tickets', ticket.id).requirements, 'Preserve me');
    assert.equal(app.store.get('local_settings', 'retained-setting').marker, 'preserve');
    await assert.rejects(startDesktopServer({ dataDir: dir, port: await port() }), /already running/);
  } finally {
    await app.close();
  }
  const restarted = await startDesktopServer({
    dataDir: dir,
    port: listenPort,
    checkCodex: async () => ({ available: false }),
    connectionOptions: { env: {} }
  });
  try {
    assert.equal(restarted.store.get('tickets', ticket.id).id, ticket.id);
    assert.deepEqual(restarted.store.get('projects', project.id), project);
  } finally {
    await restarted.close();
  }
});
test('desktop launcher rejects implicit data paths and releases its lock after a port conflict', async t => {
  await assert.rejects(startDesktopServer({}), /absolute/);
  await assert.rejects(startDesktopServer({ dataDir: 'relative/path' }), /absolute/);
  const dir = await mkdtemp(join(tmpdir(), 'peyton-desktop-conflict-'));
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  try {
    await assert.rejects(
      startDesktopServer({ dataDir: dir, port: busyPort, connectionOptions: { env: {} } }),
      error => error.code === 'EADDRINUSE'
    );
  } finally {
    await new Promise(resolve => blocker.close(resolve));
  }
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = await startDesktopServer({ dataDir: dir, port: busyPort, connectionOptions: { env: {} } });
  await app.close();
});
test('a pinned desktop restart refuses a missing or replaced database', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-restart-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const request = { dataDir: dir, port: await port(), databaseIdentity: '1:2', connectionOptions: { env: {} } };
  await assert.rejects(startDesktopServer(request), { code: 'ENOENT' });
  const fs = await import('node:fs/promises');
  const db = join(dir, 'peyton.sqlite');
  await assert.rejects(fs.stat(db), { code: 'ENOENT' });
  createStore(dir).close();
  await assert.rejects(startDesktopServer(request), /database changed/);
  const info = await fs.stat(db, { bigint: true });
  request.databaseIdentity = info.dev + ':' + info.ino;
  const app = await startDesktopServer(request);
  await app.close();
  await fs.rename(db, db + '.old');
  createStore(dir).close();
  await assert.rejects(startDesktopServer(request), /database changed/);
});

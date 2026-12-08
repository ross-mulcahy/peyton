import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, readdir, stat, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDiagnostics } from '../lib/diagnostics.mjs';
import { createApp } from '../server.mjs';
async function dir(t) {
  const root = await mkdtemp(join(tmpdir(), 'peyton-log-test-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(root, { recursive: true, force: true });
  });
  return root;
}
test('diagnostic logs rotate, expire and exclude arbitrary text, paths, credentials and query strings', async t => {
  const root = await dir(t),
    logger = createDiagnostics(root, { maxBytes: 512, fileCount: 3 });
  for (let i = 0; i < 30; i++)
    logger.log('request.failed', {
      requestId: randomUUID(),
      statusCode: 409,
      route: '/api/tickets/secret-value?token=VERY_SECRET',
      error: 'VERY_SECRET',
      answer: 'PRIVATE_ANSWER',
      token: 'VERY_SECRET',
      message: '/Users/private/name',
      method: 'POST'
    });
  await logger.flush();
  const files = await readdir(join(root, 'diagnostics'));
  assert.ok(files.length <= 3);
  let size = 0;
  for (const f of files) {
    const info = await stat(join(root, 'diagnostics', f));
    assert.ok(info.size <= 512);
    assert.equal(info.mode & 0o777, 0o600);
    size += info.size;
  }
  assert.ok(size <= 1536);
  const content = (await logger.download()).toString();
  assert.doesNotMatch(content, /VERY_SECRET|PRIVATE_ANSWER|private|secret-value/);
  assert.match(content, /api\/tickets\/:id/);
  assert.ok(
    content
      .trim()
      .split('\n')
      .every(l => JSON.parse(l).statusCode === 409)
  );
  const old = join(root, 'diagnostics', files[0]);
  await utimes(old, new Date(0), new Date(0));
  await logger.download();
  assert.ok(!(await readdir(join(root, 'diagnostics'))).includes(files[0]));
  await logger.close();
});
test('logging write failure is non-fatal and symlink log destinations are not followed', async t => {
  const root = await dir(t);
  await writeFile(join(root, 'diagnostics'), 'occupied');
  const broken = createDiagnostics(root);
  broken.log('service.started', { build: 1 });
  await broken.flush();
  assert.equal(broken.status().healthy, false);
  assert.equal(broken.status().dropped, 1);
  await broken.close();
  const other = await dir(t);
  await mkdir(join(other, 'diagnostics'));
  const target = join(other, 'secret');
  await writeFile(target, 'SECRET');
  await symlink(target, join(other, 'diagnostics', 'peyton.jsonl'));
  const logger = createDiagnostics(other);
  logger.log('service.started', { build: 1 });
  await logger.flush();
  assert.equal(logger.status().healthy, false);
  await assert.rejects(logger.download());
  assert.equal(await readFile(target, 'utf8'), 'SECRET');
  await logger.close();
});
test('service exports committed workflow transitions and correlated request failures without request bodies', async t => {
  const root = await mkdtemp(join(tmpdir(), 'peyton-log-service-'));
  const app = createApp({
    dataDir: root,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: false })
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    const { rm } = await import('node:fs/promises');
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    { csrf } = await (await fetch(base + '/api/state')).json();
  const r = await fetch(base + '/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
    body: JSON.stringify({ name: 'PRIVATE_PROJECT', workspace: 'personal', brief: 'PRIVATE_REQUIREMENTS' })
  });
  assert.equal(r.status, 200);
  const p = await r.json();
  const failed = await fetch(base + '/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
    body: JSON.stringify({ type: 'scope', projectId: p.id, provider: 'codex', brief: 'PRIVATE_QUESTION' })
  });
  assert.ok(failed.status >= 400);
  const reqId = failed.headers.get('x-peyton-request-id');
  assert.ok(reqId);
  assert.throws(() =>
    app.store.atomic(() => {
      app.store.put('projects', { ...p, name: 'ROLLED_BACK', revision: 999 });
      throw Error('ROLLBACK_SECRET');
    })
  );
  const response = await fetch(base + '/api/diagnostics/download');
  assert.match(response.headers.get('content-type'), /ndjson/);
  const raw = await response.text();
  assert.doesNotMatch(raw, /PRIVATE_|ROLLED_BACK|ROLLBACK_SECRET/);
  const events = raw
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  assert.ok(!events.some(e => e.revision === 999));
  assert.ok(events.some(e => e.event === 'state.changed' && e.recordId === p.id));
  assert.ok(events.some(e => e.event === 'request.failed' && e.requestId === reqId));
  assert.ok((await (await fetch(base + '/api/diagnostics')).json()).healthy);
});

test('the owner can turn diagnostic logging off and back on, and the choice survives a restart', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { createApp } = await import('../server.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'peyton-diag-toggle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = async () => {
    const app = createApp({
      dataDir: join(dir, 'data'),
      connectionOptions: { env: {} },
      checkCodex: async () => ({ available: false, message: 'offline' })
    });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`,
      { csrf } = await (await fetch(base + '/api/state')).json();
    return { app, base, csrf };
  };
  let { app, base, csrf } = await start();
  t.after(() => app.close().catch(() => {}));
  const set = async enabled =>
    (
      await fetch(base + '/api/diagnostics/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
        body: JSON.stringify({ enabled })
      })
    ).json();
  assert.equal((await set(false)).enabled, false);
  await new Promise(r => setTimeout(r, 200));
  const before = (await (await fetch(base + '/api/diagnostics')).json()).written;
  await fetch(base + '/api/projects/missing/notes');
  await fetch(base + '/api/build');
  assert.equal((await (await fetch(base + '/api/diagnostics')).json()).written, before);
  await app.close();
  ({ app, base, csrf } = await start());
  t.after(() => app.close().catch(() => {}));
  assert.equal((await (await fetch(base + '/api/diagnostics')).json()).enabled, false);
  assert.equal((await set(true)).enabled, true);
});

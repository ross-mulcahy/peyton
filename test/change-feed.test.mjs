import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-changes-'));
  const app = createApp({
    dataDir: join(dir, 'data'),
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: false, message: 'offline' })
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.server.address().port}`;
  return { app, url };
}

// Reads server-sent events until `count` change notices have arrived.
async function changeNotices(response, count) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const notices = [];
  while (notices.length < count) {
    const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block.split('\n').find(line => line.startsWith('data: '));
      if (/^event: change$/m.test(block) && data) notices.push(JSON.parse(data.slice(6)));
    }
  }
  await reader.cancel().catch(() => {});
  return notices;
}

test('/api/events pushes a change notice when the workspace changes', async t => {
  const { app, url } = await fixture(t);
  const response = await fetch(url + '/api/events');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const pending = changeNotices(response, 2);
  // Wait for the connection to register before changing anything.
  for (let i = 0; i < 100 && app.changes.clientCount() === 0; i++) await new Promise(r => setTimeout(r, 5));
  const before = app.store.version();
  app.store.put('local_settings', { id: 'change-feed-test', value: 1 });
  const [initial, changed] = await pending;
  assert.equal(initial.version, before);
  assert.ok(changed.version > before);
});

test('bursts of run events are coalesced into few notices', async t => {
  const { app, url } = await fixture(t);
  const controller = new AbortController();
  const response = await fetch(url + '/api/events', { signal: controller.signal });
  for (let i = 0; i < 100 && app.changes.clientCount() === 0; i++) await new Promise(r => setTimeout(r, 5));
  // Collect every notice for 400 ms while 50 events arrive in quick succession.
  const collected = changeNotices(response, 1000);
  setTimeout(() => controller.abort(), 400);
  for (let n = 0; n < 50; n++) {
    app.store.appendRunEvent('burst', { type: 'agent_message', text: String(n), at: new Date().toISOString() });
    await new Promise(r => setTimeout(r, 2));
  }
  const notices = await collected.catch(() => []);
  assert.equal(app.store.runEventCount('burst'), 50);
  // One notice on connect, then at most one per 250 ms.
  assert.ok(notices.length >= 2 && notices.length <= 4, `got ${notices.length} notices`);
});

test('/api/events refuses other methods and cross-origin browsers', async t => {
  const { url } = await fixture(t);
  assert.equal((await fetch(url + '/api/events', { method: 'POST' })).status, 405);
  const crossOrigin = await fetch(url + '/api/events', { headers: { Origin: 'http://evil.example' } });
  assert.equal(crossOrigin.status, 403);
});

test('closing the app ends open event streams', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-changes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = createApp({
    dataDir: join(dir, 'data'),
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: false, message: 'offline' })
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/events`);
  const reader = response.body.getReader();
  await reader.read();
  await app.close();
  let done = false;
  while (!done) ({ done } = await reader.read());
  assert.equal(done, true);
});

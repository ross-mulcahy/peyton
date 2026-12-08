import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, symlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { screenshotPNG, saveScreenshot, readScreenshot } from '../lib/ticket-images.mjs';
import { createStore } from '../lib/store.mjs';
import { createApp } from '../server.mjs';
import { validateBackup } from '../lib/backups.mjs';
import { buildPrompt } from '../lib/workers.mjs';
const crc = b => {
  let n = 0xffffffff;
  for (const byte of b) {
    n ^= byte;
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  }
  return (n ^ 0xffffffff) >>> 0;
};
function chunk(kind, data = Buffer.alloc(0)) {
  const length = Buffer.alloc(4),
    sum = Buffer.alloc(4),
    type = Buffer.from(kind);
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc(Buffer.concat([type, data])));
  return Buffer.concat([length, type, data, sum]);
}
export function png(metadata = false) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    ...(metadata ? [chunk('tEXt', Buffer.from('Private metadata'))] : []),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255]))),
    chunk('IEND')
  ]);
}
test('PNG validation bounds decoding, rejects active content/corruption and strips ancillary metadata', () => {
  const clean = screenshotPNG(png(true));
  assert.equal(clean.width, 2);
  assert.equal(clean.height, 1);
  assert.equal(clean.bytes.includes(Buffer.from('Private metadata')), false);
  assert.deepEqual(clean.bytes, png());
  for (const b of [
    Buffer.from('<svg onload="alert(1)"></svg>'),
    png().subarray(0, 40),
    Buffer.concat([png(), Buffer.from('extra')]),
    Buffer.alloc(3 * 1024 * 1024)
  ])
    assert.throws(() => screenshotPNG(b));
  const damaged = Buffer.from(png());
  damaged[45] ^= 1;
  assert.throws(() => screenshotPNG(damaged), /checksum/);
});
test('screenshot storage is private, immutable, bounded and rejects symlinks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-images-')),
    store = createStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const project = store.put('projects', { id: '11111111-1111-4111-8111-111111111111', workspace: 'personal' }),
    ticket = store.newTicket(project, { title: 'Synthetic screenshot ticket' });
  const saved = await saveScreenshot(store, dir, ticket.id, {
      data: png(true).toString('base64'),
      filename: '../unsafe.png',
      caption: 'Example only'
    }),
    image = await readScreenshot(dir, ticket.id, saved.screenshot);
  assert.equal(saved.screenshot.filename.includes('/'), false);
  assert.equal((await stat(image.path)).mode & 0o777, 0o600);
  assert.deepEqual(image.bytes, png());
  await writeFile(image.path, 'changed');
  await assert.rejects(readScreenshot(dir, ticket.id, saved.screenshot));
  for (let i = 1; i < 6; i++)
    await saveScreenshot(store, dir, ticket.id, { data: png().toString('base64'), filename: 'Shot.png' });
  await assert.rejects(saveScreenshot(store, dir, ticket.id, { data: png().toString('base64') }), /limit/);
  assert.equal(store.get('tickets', ticket.id).screenshots.length, 6);
  const other = store.newTicket(project, { title: 'Symlink fixture' });
  await symlink('/tmp', join(dir, 'runs', other.id));
  await assert.rejects(saveScreenshot(store, dir, other.id, { data: png().toString('base64') }), /regular directory/);
});
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'peyton-image-app-'));
  let received;
  const app = createApp({
    dataDir: root,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async input => {
        received = input;
        return { outcome: 'completed', summary: 'Synthetic phase complete', deliverables: [], questions: [] };
      }
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const req = async (path, body, method = 'POST', ok = 200) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    assert.equal(response.status, ok, await response.clone().text());
    return response.headers.get('content-type')?.startsWith('image/')
      ? Buffer.from(await response.arrayBuffer())
      : response.json();
  };
  const project = await req('/api/projects', { name: 'Screenshot fixture', workspace: 'personal' }),
    ticket = await req('/api/tickets', {
      projectId: project.id,
      title: 'Visual review',
      requirements: 'Synthetic requirement',
      acceptance: 'Synthetic acceptance',
      phases: ['Build'],
      provider: 'codex'
    });
  return {
    app,
    root,
    base,
    token,
    req,
    project,
    ticket,
    get received() {
      return received;
    }
  };
}
test('uploads feed Codex pixels, keep baselines locked, and retain screenshots with rejection feedback', async t => {
  const f = await fixture(t);
  const saved = await f.req(`/api/tickets/${f.ticket.id}/screenshots`, {
    data: png().toString('base64'),
    filename: 'My screenshot.png',
    caption: 'Build 45: the table is cut off.'
  });
  assert.deepEqual(
    await f.req(`/api/tickets/${f.ticket.id}/screenshots/${saved.screenshot.id}`, undefined, 'GET'),
    png()
  );
  const run = await f.req('/api/runs', { type: 'execute', ticketId: f.ticket.id, provider: 'codex', effort: 'low' });
  for (let i = 0; i < 200 && f.app.store.get('runs', run.id).status === 'running'; i++)
    await new Promise(r => setTimeout(r, 10));
  assert.equal(f.received.images.length, 1);
  assert.deepEqual(await readFile(f.received.images[0]), png());
  assert.match(f.received.prompt, /"mode":"images"/);
  assert.match(f.received.prompt, /table is cut off/);
  const before = f.app.store.get('tickets', f.ticket.id),
    next = await f.req(`/api/tickets/${f.ticket.id}/screenshots`, {
      data: png().toString('base64'),
      filename: 'Another.png',
      caption: 'After refresh'
    });
  assert.deepEqual(next.ticket.baseline, before.baseline);
  await f.req('/api/queue/settings', { paused: true });
  const rejected = await f.req(`/api/tickets/${f.ticket.id}/review`, {
    decision: 'request_changes',
    feedback: 'Match these screenshots',
    revision: next.ticket.revision,
    expectedUpdatedAt: next.ticket.updatedAt
  });
  assert.equal(rejected.reviews.at(-1).screenshotIds.length, 2);
  assert.equal(rejected.notes.at(-1).text, 'Match these screenshots');
  assert.ok(rejected.reviews.at(-1).restartQueueId);
  await f.req(`/api/tickets/${f.ticket.id}/screenshots/${saved.screenshot.id}`, {}, 'DELETE');
  assert.deepEqual(
    await f.req(`/api/tickets/${f.ticket.id}/screenshots/${saved.screenshot.id}`, undefined, 'GET'),
    png()
  );
  assert.equal(f.app.store.get('tickets', f.ticket.id).screenshots.filter(s => !s.removedAt).length, 1);
  assert.equal(f.app.store.get('runs', run.id).context.ticketScreenshots.length, 1);
});
test('backup/restore retains active and historical screenshots and rejects missing or altered files', async t => {
  const f = await fixture(t),
    saved = await f.req(`/api/tickets/${f.ticket.id}/screenshots`, {
      data: png().toString('base64'),
      caption: 'Synthetic backup evidence'
    });
  await f.req(`/api/tickets/${f.ticket.id}/screenshots/${saved.screenshot.id}`, {}, 'DELETE');
  const backup = await f.req('/api/backups', {}),
    payload = await f.req(`/api/backups/${backup.id}/download`, undefined, 'GET');
  assert.ok(validateBackup(payload));
  assert.ok(payload.files.some(f => f.path.endsWith(saved.screenshot.id + '.png')));
  const bad = structuredClone(payload);
  bad.files = [];
  bad.sha256 = createHash('sha256')
    .update(JSON.stringify({ createdAt: bad.createdAt, data: bad.data, files: bad.files }))
    .digest('hex');
  assert.throws(() => validateBackup(bad), /screenshot is missing/);
  const preview = await f.req('/api/backups/preview', { backup: payload });
  await f.req('/api/backups/restore', { token: preview.token, confirm: true });
  assert.deepEqual(
    await f.req(`/api/tickets/${f.ticket.id}/screenshots/${saved.screenshot.id}`, undefined, 'GET'),
    png()
  );
});
test('Space restrictions still gate image-bearing runs and DeepSeek context honestly remains captions-only', async t => {
  const f = await fixture(t);
  await f.req(`/api/tickets/${f.ticket.id}/screenshots`, {
    data: png().toString('base64'),
    caption: 'Synthetic observation'
  });
  await f.req('/api/provider-policies', { work: [], personal: [] });
  await f.req('/api/runs', { type: 'execute', ticketId: f.ticket.id, provider: 'codex', effort: 'low' }, 'POST', 403);
  assert.equal(f.received, undefined);
  const ticket = f.app.store.get('tickets', f.ticket.id),
    prompt = buildPrompt({
      type: 'execute',
      project: f.project,
      ticket,
      phase: ticket.phases[0],
      history: [],
      screenshots: ticket.screenshots,
      imageMode: 'captions-only'
    });
  assert.match(prompt, /captions-only/);
  assert.match(prompt, /not the image pixels/);
  assert.doesNotMatch(prompt, /base64/);
});

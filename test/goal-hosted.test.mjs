import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { cloudBundle, probeCloud } from '../lib/goal-cloud.mjs';

test('generated worker enforces shared record roles and protects owner history across revocation', async t => {
  const { dir } = await temporaryWorkspace(t, 'member-site-');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const env = {
    DB: {
      prepare(query) {
        const s = db.prepare(query.replace('INSERT IGNORE', 'INSERT OR IGNORE'));
        let args = [];
        return {
          bind(...values) {
            args = values;
            return this;
          },
          run: async () => s.run(...args),
          first: async () => s.get(...args) ?? null,
          all: async () => ({ results: s.all(...args) })
        };
      }
    }
  };
  const key = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(key).digest('hex');
  const hash = '1'.repeat(64),
    index = Buffer.from('<main>Shared workspace</main>');
  const folder = await cloudBundle(
    new Map([['/index.html', { body: index, contentType: 'text/html' }]]),
    hash,
    dir,
    digest
  );
  const { default: worker } = await import(pathToFileURL(join(folder, 'handler.js')));
  const origin = 'https://members.space.fast';
  const fetchSite = (url, options) => worker.fetch(new Request(url, options), env);
  const owner = { 'X-Workspace': key };
  const call = (path, headers = {}, value = null, method = value ? 'POST' : 'GET') =>
    fetchSite(origin + '/api/' + path, {
      headers: { 'Content-Type': 'application/json', ...headers },
      method,
      body: value ? JSON.stringify(value) : undefined
    });
  const read = async r => {
    assert.equal(r.status, 200);
    return r.json();
  };
  const grant = async role => {
    const { member, code } = await read(await call('members', owner, { action: 'invite', name: 'Test', role }));
    const res = await call('unlock', { Origin: origin }, { code });
    assert.equal(res.status, 200);
    assert.equal((await call('unlock', { Origin: origin }, { code })).status, 401);
    const Cookie = res.headers.get('Set-Cookie').split(';')[0];
    const headers = { Cookie, Origin: origin, 'X-Workspace': randomBytes(32).toString('hex') };
    assert.equal((await read(await call('access', headers))).role, role);
    return { id: member.id, headers };
  };
  const probe = () => probeCloud(origin, hash, index, new AbortController().signal, fetchSite, key, 2);
  assert.deepEqual(await probe(), { revision: 0, records: 0 });
  const viewer = await grant('viewer'),
    editor = await grant('editor');
  const row = 'records/notes/first',
    body = { revision: 0, data: { name: 'First' } };
  assert.equal((await call(row)).status, 401);
  assert.equal((await call(row, viewer.headers, body, 'PUT')).status, 403);
  assert.equal((await call(row, { Cookie: editor.headers.Cookie }, body, 'PUT')).status, 403);
  assert.equal((await read(await call(row, editor.headers, body, 'PUT'))).revision, 1);
  assert.equal((await call(row, editor.headers, body, 'PUT')).status, 409);
  assert.deepEqual((await read(await call('records/notes?limit=1', viewer.headers))).items[0].data, body.data);
  assert.equal((await call(row, viewer.headers, { revision: 1 }, 'DELETE')).status, 403);
  assert.ok((await read(await call(row, editor.headers, { revision: 1 }, 'DELETE'))).archived);
  assert.equal((await read(await call('records/notes?archived=1', viewer.headers))).items.length, 1);
  await read(await call('state', owner, body, 'PUT'));
  assert.equal((await call('state', viewer.headers, body, 'PUT')).status, 403);
  assert.equal((await call('state?revision=1', editor.headers)).status, 403);
  assert.equal((await call('members', editor.headers)).status, 401);
  assert.equal((await call('probe', viewer.headers)).status, 401);
  await read(await call('members', owner, { action: 'revoke', id: editor.id }));
  assert.equal((await call('state', editor.headers)).status, 401);
  assert.equal((await call(row, editor.headers)).status, 401);
  assert.deepEqual(await probe(), { revision: 1, records: 1 });
});

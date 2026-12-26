import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { cloudHandler } from '../lib/goal-cloud-api.mjs';

const origin = 'https://demo.example';
const token = 'a'.repeat(64);
const request = (body, options = {}) =>
  new Request(origin + (options.path ?? '/api/state'), {
    method: options.method ?? (body === undefined ? 'GET' : 'PUT'),
    headers: { 'X-Workspace': options.key ?? token, 'Content-Type': 'application/json', ...options.headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
const write = (revision = 0, value = 'α 💡') => ({ revision, data: { value } });
const read = async (response, expected = 200) => {
  assert.equal(response.status, expected);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.has('access-control-allow-origin'), false);
  return response.json();
};

// Execute the actual SQL on a disposable DB, translating the single MySQL
// insert modifier. Deliberately omit affected-row counts like the worker API.
function database(t) {
  const db = new DatabaseSync(':memory:');
  const log = [];
  t.after(() => db.close());
  function prepare(sql) {
    const query = db.prepare(sql.replace('INSERT IGNORE', 'INSERT OR IGNORE'));
    let args = [];
    const statement = {
      bind(...values) {
        args = values;
        return statement;
      },
      async first() {
        log.push([sql, args]);
        return query.get(...args) ?? null;
      },
      async run() {
        log.push([sql, args]);
        query.run(...args);
        return {};
      }
    };
    return statement;
  }
  return { prepare, log, db };
}

test('health does not need storage, cross-origin and invalid capability requests fail without accessing data', async () => {
  const api = cloudHandler(undefined, 'release-1');
  assert.deepEqual(await read(await api(new Request(origin + '/api/health'))), { release: 'release-1' });
  await read(await api(request(undefined, { method: 'OPTIONS' })), 405);
  await read(await api(request(undefined, { path: '/api/other' })), 404);
  await read(await api(request(write(), { method: 'POST' })), 405);
  for (const key of ['', token.slice(1), token + '1', token.toUpperCase(), 'g'.repeat(64)])
    await read(await api(request(undefined, { key })), 401);
  await read(await api(new Request(origin + '/api/state?workspace=' + token)), 401);
  for (const from of ['null', origin + '.other', 'http://demo.example']) {
    await read(await api(request(undefined, { headers: { Origin: from } })), 403);
    await read(await api(request(write(), { headers: { Origin: from } })), 403);
  }
  await read(await api(request()), 503);
});

for (const mode of ['memory', 'SQL']) {
  test(mode + ' isolates workspaces and rejects stale writes and competing creates', async t => {
    const db = mode === 'SQL' ? database(t) : null;
    const api = cloudHandler(db, 'build');
    const peer = db ? cloudHandler(db, 'another') : api;
    assert.deepEqual(await read(await api(request())), { revision: 0, data: null });
    for (const revision of [0, 1, 2]) {
      const responses = await Promise.all([api(request(write(revision, 'A'))), peer(request(write(revision, 'B')))]);
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
      const success = await read(responses.find(r => r.ok));
      assert.equal(success.revision, revision + 1);
      assert.deepEqual(await read(await peer(request())), success);
      await read(await api(request(write(revision, 'stale'))), 409);
      assert.deepEqual(await read(await api(request())), success);
    }
    const other = { key: 'b'.repeat(64), headers: { Origin: origin } };
    assert.deepEqual(await read(await api(request(undefined, other))), { revision: 0, data: null });
    assert.deepEqual(await read(await api(request(write(), other))), write(1));
    assert.deepEqual(await read(await peer(request(undefined, other))), write(1));
    assert.equal((await read(await api(request()))).revision, 3);
  });
  test(mode + ' enforces the full UTF-8 byte limit and rejects malformed JSON without mutation', async t => {
    const db = mode === 'SQL' ? database(t) : null;
    const api = cloudHandler(db, 'build');
    await read(await api(request(write(), { headers: { 'Content-Type': 'text/plain' } })), 415);
    for (const body of [
      '',
      '{',
      null,
      42,
      [],
      {},
      { data: {} },
      { revision: 0 },
      { revision: 0, data: null },
      { revision: 0, data: [] },
      write('0'),
      write(-1),
      write(1.5),
      write(Number.MAX_SAFE_INTEGER),
      { ...write(), extra: true }
    ])
      await read(await api(request(body)), 400);
    const bytes = 24576 - Buffer.byteLength(JSON.stringify(write(0, '')));
    const full = write(0, 'é'.repeat(Math.floor(bytes / 2)) + 'x'.repeat(bytes % 2));
    await read(await api(request(write(0, full.data.value + '!'))), 413);
    await read(await api(request(write(), { headers: { 'Content-Length': '24577' } })), 413);
    assert.deepEqual(
      await read(await api(request(full, { headers: { 'Content-Type': 'application/json; charset=utf-8' } }))),
      { ...full, revision: 1 }
    );
    if (db) {
      assert.ok(db.log.every(([sql, args]) => Buffer.byteLength(sql + JSON.stringify(args)) < 65536));
      assert.ok(!JSON.stringify(db.log).includes(token));
    }
  });
  test(mode + ' holds a bounded number of workspaces, expires old records and preserves renewed ones', async t => {
    const db = mode === 'SQL' ? database(t) : null;
    const api = cloudHandler(db, 'build');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const key = n => n.toString(16).padStart(64, '0');
    for (let i = 0; i < 256; i++) assert.equal((await api(request(write(), { key: key(i) }))).status, 200);
    await read(await api(request(write())), 503);
    await read(await api(request(write(), { key: key(0) })), 409);
    now += 86400000;
    await read(await api(request(write(1), { key: key(1) })));
    now += 6 * 86400000;
    assert.deepEqual(await read(await api(request(undefined, { key: key(0) }))), { revision: 0, data: null });
    await read(await api(request(write(1), { key: key(0) })), 409);
    await read(await api(request(write())));
    assert.deepEqual(await read(await api(request(undefined, { key: key(1) }))), write(2));
    if (db) assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_state').get().n, 2);
  });
}

test('a failed SQL call never returns credentials or silently falls back to local state', async () => {
  const api = cloudHandler(
    {
      prepare() {
        throw new Error('test-private-database-info');
      }
    },
    'release'
  );
  for (const req of [request(), request(write())])
    assert.deepEqual(await read(await api(req), 503), { error: 'Storage unavailable' });
});

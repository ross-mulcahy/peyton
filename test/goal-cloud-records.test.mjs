import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRecordStore } from '../lib/goal-cloud-records.mjs';

const workspace = 'a'.repeat(64);
const other = 'b'.repeat(64);
const item = '/tasks/task-1';
const request = (path = '', body = undefined, method = body === undefined ? 'GET' : 'PUT', headers = {}) =>
  new Request('https://owner.example/api/records' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body)
  });
async function read(response, expected = 200) {
  assert.equal(response.status, expected);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.has('access-control-allow-origin'), false);
  const body = await response.text();
  for (const secret of [workspace, other, 'write_tag', 'wp_peyton_', 'private SQL diagnostic'])
    assert.ok(!body.includes(secret));
  return JSON.parse(body);
}
const change = (revision = 0, value = 'Příliš 🐶') => ({ revision, data: { value } });

// No affected-row counts are available. Exercise the actual statements on
// SQLite with the one MySQL insert modifier rewritten, including page reads.
function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const adapter = {
    db,
    interrupt: null,
    prepare(sql) {
      if (adapter.interrupt?.test(sql)) {
        adapter.interrupt = null;
        throw new Error('private SQL diagnostic ' + workspace);
      }
      const statement = db.prepare(sql.replace('INSERT IGNORE', 'INSERT OR IGNORE'));
      let args = [];
      return {
        bind(...values) {
          assert.ok(Buffer.byteLength(sql + JSON.stringify(values)) < 65536);
          args = values;
          return this;
        },
        async run() {
          statement.run(...args);
          return {};
        },
        async first() {
          return statement.get(...args) ?? null;
        },
        async all() {
          return { results: statement.all(...args), success: true };
        }
      };
    }
  };
  return adapter;
}

for (const mode of ['memory', 'SQL']) {
  const setup = t => {
    const db = mode === 'SQL' ? database(t) : null;
    const store = createRecordStore(db);
    const peer = db ? createRecordStore(db) : store;
    return { store, peer };
  };
  test(mode + ' rechecks editor rights after consuming the body and before any data mutation', async t => {
    const { store } = setup(t);
    async function denied(upload) {
      let checked = false;
      const response = await store(upload, workspace, async () => {
        checked = upload.bodyUsed;
        return false;
      });
      assert.equal(checked, true);
      await read(response, 401);
    }
    await denied(request(item, change()));
    await read(await store(request(item), workspace), 404);
    const initial = await read(await store(request(item, change()), workspace));
    await denied(request(item, change(1)));
    await denied(request(item, { revision: 1 }, 'DELETE'));
    assert.deepEqual(await read(await store(request(item), workspace)), initial);
  });
  test(mode + ' isolates workspaces, collections and competing writes across workers', async t => {
    const { store, peer } = setup(t);
    assert.equal(await store.ready(), 1);
    assert.deepEqual(await read(await store(request(), workspace)), { schema: 1, used: 0, capacity: 1024 });
    await read(await store(request(item), workspace), 404);
    await read(await store(request(item, change(1)), workspace), 409);
    for (const revision of [0, 1, 2]) {
      const responses = await Promise.all([
        store(request(item, change(revision, 'A')), workspace),
        peer(request(item, change(revision, 'B')), workspace)
      ]);
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
      const winner = await read(responses.find(r => r.ok));
      assert.deepEqual(winner, {
        id: 'task-1',
        revision: revision + 1,
        archived: false,
        data: { value: winner.data.value }
      });
      assert.ok(['A', 'B'].includes(winner.data.value));
      assert.deepEqual(await read(await peer(request(item), workspace)), winner);
      await read(await store(request(item, change(revision)), workspace), 409);
    }
    await read(await store(request(item), other), 404);
    await read(await store(request(item, change()), other));
    await read(await store(request('/notes/task-1', change()), workspace));
    assert.equal((await read(await store(request(item), workspace))).revision, 3);
    assert.equal((await read(await store(request(), workspace))).used, 2);
    assert.equal((await read(await store(request(), other))).used, 1);
  });

  test(mode + ' archives atomically, rejects stale recreations and restores via PUT', async t => {
    const { store, peer } = setup(t);
    const current = await read(await store(request(item, change()), workspace));
    const results = await Promise.all([
      store(request(item, { revision: 1 }, 'DELETE'), workspace),
      peer(request(item, { revision: 1 }, 'DELETE'), workspace)
    ]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const archived = { ...current, archived: true, revision: 2 };
    assert.deepEqual(await read(results.find(r => r.ok)), archived);
    assert.deepEqual(await read(await peer(request(item), workspace)), archived);
    assert.deepEqual(await read(await peer(request('/tasks'), workspace)), { items: [], next: null });
    assert.deepEqual(await read(await peer(request('/tasks?archived=1'), workspace)), {
      items: [archived],
      next: null
    });
    for (const revision of [0, 1]) await read(await peer(request(item, change(revision)), workspace), 409);
    await read(await store(request(item, { revision: 2 }, 'DELETE'), workspace), 409);
    assert.deepEqual(await read(await peer(request(item, change(2)), workspace)), { ...current, revision: 3 });
    assert.equal((await read(await store(request(), workspace))).used, 1);
  });

  test(mode + ' pages by ASCII key, independent of inserts before the cursor', async t => {
    const { store, peer } = setup(t);
    const ids = ['a2', 'a_', 'a', 'a-', 'aa', '0', 'z'.repeat(64)];
    for (const id of ids) await read(await store(request('/tasks/' + id, change()), workspace));
    await read(await peer(request('/tasks/a1', change()), other));
    await read(await peer(request('/notes/a1', change()), workspace));
    const first = await read(await store(request('/tasks?limit=3'), workspace));
    assert.deepEqual(
      first.items.map(r => r.id),
      ['0', 'a', 'a-']
    );
    assert.equal(first.next, 'a-');
    await read(await peer(request('/tasks/1', change()), workspace));
    const rest = await read(await peer(request('/tasks?limit=4&after=' + first.next), workspace));
    assert.deepEqual(
      rest.items.map(r => r.id),
      ['a2', 'a_', 'aa', 'z'.repeat(64)]
    );
    assert.equal(rest.next, null);
  });

  test(mode + ' accepts at most 8 KiB UTF-8 per request and rejects malformed writes without mutation', async t => {
    const { store } = setup(t);
    const room = 8192 - Buffer.byteLength(JSON.stringify(change(0, '')));
    const full = change(0, 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2));
    await read(await store(request(item, change(0, full.data.value + '!')), workspace), 413);
    await read(await store(request(item, change(), 'PUT', { 'Content-Length': '8193' }), workspace), 413);
    await read(await store(request(item, change(), 'PUT', { 'Content-Type': 'text/plain' }), workspace), 415);
    for (const body of [
      null,
      '{}',
      '[]',
      '{',
      new Uint8Array([0xff]),
      { revision: 0 },
      { data: {} },
      { revision: 0, data: [] },
      change(-1),
      change('0'),
      change(0.5),
      change(Number.MAX_SAFE_INTEGER),
      { ...change(), extra: true },
      '{"revision":0,"data":{"tooBig":1e999}}'
    ])
      await read(await store(request(item, body), workspace), 400);
    for (const body of [{ revision: 0 }, {}, change(1)])
      await read(await store(request(item, body, 'DELETE'), workspace), 400);
    assert.deepEqual(await read(await store(request(item, full), workspace)), {
      ...full,
      revision: 1,
      id: 'task-1',
      archived: false
    });
  });

  test(
    mode + ' bounds total slots across collections under concurrent creation and keeps archives recoverable',
    async t => {
      const { store, peer } = setup(t);
      for (let n = 0; n < 1023; n++)
        assert.equal((await store(request('/tasks/' + n, change()), workspace)).status, 200);
      const responses = await Promise.all([
        store(request('/tasks/last', change()), workspace),
        peer(request('/notes/last', change()), workspace)
      ]);
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 507]);
      const first = await read(await store(request('/tasks'), workspace));
      assert.equal(first.items.length, 25);
      assert.equal(first.next, first.items.at(-1).id);
      await read(await peer(request('/tasks/0', { revision: 1 }, 'DELETE'), workspace));
      await read(await store(request('/notes/overflow', change()), workspace), 507);
      await read(await store(request('/tasks/0', change()), workspace), 409);
      await read(await store(request('/tasks/0', change(2)), workspace));
      assert.equal((await read(await store(request(), workspace))).used, 1024);
      await read(await store(request(item, change()), other));
    }
  );
}

test('minimal SQL adapters can page using only first() and run()', async t => {
  const adapter = database(t);
  const store = createRecordStore({
    prepare(sql) {
      const statement = adapter.prepare(sql);
      delete statement.all;
      return statement;
    }
  });
  for (const id of ['b', 'a', 'c']) await read(await store(request('/tasks/' + id, change()), workspace));
  const page = await read(await store(request('/tasks?limit=2'), workspace));
  assert.deepEqual(
    page.items.map(row => row.id),
    ['a', 'b']
  );
  assert.equal(page.next, 'b');
  const rest = await read(await store(request('/tasks?limit=2&after=b'), workspace));
  assert.deepEqual(
    rest.items.map(row => row.id),
    ['c']
  );
  assert.equal(rest.next, null);
});

test('rejects invalid routing, identifiers, queries and workspace digests', async () => {
  const store = createRecordStore(null);
  for (const value of [undefined, null, '', 'abc', workspace.toUpperCase()])
    await read(await store(request(), value), 401);
  for (const path of [
    '/',
    '/1',
    '/a/',
    '/a/.env',
    '/A',
    '/a/B',
    '/a/b/c',
    '/a/%2F',
    '/a/b%27',
    '/a/-1',
    '/' + 'a'.repeat(33),
    '/a/' + 'a'.repeat(65)
  ])
    await read(await store(request(path), workspace), 404);
  for (const path of [
    '?limit=1',
    '/a/b?limit=1',
    '/a?limit=51',
    '/a?limit=1&limit=1',
    '/a?limit=0',
    '/a?archived=true',
    '/a?after=',
    '/a?after=%27',
    '/a?secret=1'
  ])
    await read(await store(request(path), workspace), 400);
  for (const path of ['', '/a']) await read(await store(request(path, change()), workspace), 405);
  await read(await store(request(item, change(), 'POST'), workspace), 405);
});

test('local previews bound aggregate memory while permitting edits at capacity', async () => {
  const previews = createRecordStore(null);
  for (let n = 0; n < 16; n++) await read(await previews(request(item, change()), String(n).padStart(64, '0')));
  await read(await previews(request(item, change()), workspace), 507);
  await read(await previews(request(item, change(1)), '0'.repeat(64)));
  const store = createRecordStore(null);
  for (const key of [workspace, other]) {
    for (let n = 0; n < 1024; n++) assert.equal((await store(request('/tasks/' + n, change()), key)).status, 200);
  }
  await read(await store(request(item, change()), 'c'.repeat(64)), 507);
  await read(await store(request('/tasks/0', change(1)), workspace));
});

test('migrations recover after partial DDL, preserve prior state and refuse incompatible worker downgrades', async t => {
  const adapter = database(t);
  const { db } = adapter;
  db.exec(
    "CREATE TABLE wp_peyton_owner(slot INTEGER PRIMARY KEY,payload TEXT); INSERT INTO wp_peyton_owner VALUES(0,'original')"
  );
  adapter.interrupt = /INSERT IGNORE INTO wp_peyton_record_schema/;
  const store = createRecordStore(adapter);
  await assert.rejects(store.ready(), /^Error: Storage unavailable$/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_record_schema').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_records').get().n, 0);
  assert.deepEqual(await Promise.all([store.ready(), createRecordStore(adapter).ready()]), [1, 1]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_record_schema').get().n, 1);
  const initial = await read(await store(request(item, change()), workspace));
  db.exec("ALTER TABLE wp_peyton_records ADD COLUMN extra_note TEXT DEFAULT 'future'");
  const rollback = createRecordStore(adapter);
  assert.equal(await rollback.ready(), 1);
  assert.deepEqual(await read(await rollback(request(item), workspace)), initial);
  await read(await rollback(request(item, change(1)), workspace));
  assert.equal(db.prepare('SELECT extra_note FROM wp_peyton_records').get().extra_note, 'future');
  db.exec('INSERT INTO wp_peyton_record_schema VALUES (2)');
  for (const worker of [store, rollback, createRecordStore(adapter)]) {
    await assert.rejects(worker.ready(), /^Error: Storage unavailable$/);
    await read(await worker(request(item, change(2)), workspace), 503);
  }
  assert.equal(db.prepare('SELECT revision FROM wp_peyton_records').get().revision, 2);
  assert.equal(db.prepare('SELECT payload FROM wp_peyton_owner').get().payload, 'original');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_record_schema').get().n, 2);
});

test('probe detects broken record storage without recreating data or disclosing diagnostics', async t => {
  const adapter = database(t);
  const store = createRecordStore(adapter);
  await store.ready();
  adapter.interrupt = /INSERT IGNORE INTO wp_peyton_records/;
  assert.deepEqual(await read(await store(request(item, change()), workspace), 503), { error: 'Storage unavailable' });
  const saved = await read(await store(request(item, change()), workspace));
  await store.ready();
  assert.deepEqual(await read(await store(request(item), workspace)), saved);
  adapter.db.exec('ALTER TABLE wp_peyton_records RENAME TO previous_records');
  await assert.rejects(createRecordStore(adapter).ready(), /^Error: Storage unavailable$/);
  await read(await store(request(item), workspace), 503);
  assert.equal(adapter.db.prepare('SELECT COUNT(*) AS n FROM previous_records').get().n, 1);
});

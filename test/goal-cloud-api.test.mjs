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

const ownerDigest = async (value = token) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Buffer.from(digest).toString('hex');
};
const previous = revision => request(undefined, { path: '/api/state?revision=' + revision });
const probe = { path: '/api/probe' };

test('only the provisioned owner can touch persistent storage, including historical reads and probes', async t => {
  const db = database(t);
  const digest = await ownerDigest();
  const api = cloudHandler(db, 'v1', digest);
  assert.deepEqual(await read(await api(new Request(origin + '/api/health'))), { release: 'v1' });
  for (const key of ['', digest, 'e'.repeat(64)]) {
    await read(await api(request(undefined, { key })), 401);
    await read(await api(request('{', { key })), 401);
    await read(await api(request(write(), { key })), 401);
    await read(await api(request(undefined, { key, path: '/api/state?revision=1' })), 401);
    await read(await api(request(undefined, { key, ...probe })), 401);
  }
  await read(await api(request(write(), probe)), 405);
  await read(await api(request(undefined, { ...probe, headers: { Origin: 'https://other.example' } })), 403);
  await read(await cloudHandler(db, 'v1', '')(request(write())), 401);
  assert.deepEqual(db.log, []);
  for (const local of [cloudHandler(null, 'v1', digest), cloudHandler(db, 'v1')]) {
    await read(await local(request(undefined, probe)), 404);
    assert.deepEqual(await read(await local(request(write(), { key: 'b'.repeat(64) }))), write(1));
  }
});

test('owner data survives restarts and demo expiry with atomic concurrent revisions and bounded recovery', async t => {
  const db = database(t);
  const digest = await ownerDigest();
  const api = cloudHandler(db, 'v1', digest);
  const peer = cloudHandler(db, 'v2', digest);
  const versions = [{ revision: 0, data: null }];
  assert.deepEqual(await read(await api(request())), versions[0]);
  await read(await api(request(write(1))), 409);
  for (let revision = 0; revision < 6; revision++) {
    const responses = await Promise.all([
      api(request(write(revision, 'A' + revision))),
      peer(request(write(revision, 'B' + revision)))
    ]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const winner = await read(responses.find(r => r.ok));
    versions.push(winner);
    assert.equal(winner.revision, revision + 1);
    await read(await peer(request(write(revision, 'loser'))), 409);
    assert.deepEqual(await read(await api(request())), winner);
    for (let i = 1; i < versions.length; i++) {
      if (i <= revision - 3) await read(await peer(previous(i)), 404);
      else assert.deepEqual(await read(await peer(previous(i))), versions[i]);
    }
  }
  const future = Date.now() + 365 * 86400000;
  t.mock.method(Date, 'now', () => future);
  const restarted = cloudHandler(db, 'v3', digest);
  await read(await cloudHandler(db, 'demo')(request(write())));
  assert.deepEqual(await read(await restarted(request())), versions[6]);
  const recovered = await read(await restarted(previous(3)));
  await read(await restarted(request(recovered)), 409);
  const restored = { revision: 6, data: recovered.data };
  assert.deepEqual(await read(await restarted(request(restored))), { ...restored, revision: 7 });
  assert.deepEqual(await read(await api(previous(6))), versions[6]);
  await read(await api(previous(3)), 404);
  await read(await api(previous(8)), 404);
  for (const n of ['', '-1', '0', '01', '1&revision=2', '1.2', '9007199254740992'])
    await read(await api(previous(n)), 400);
  await read(await api(request(write(7), { path: '/api/state?revision=6' })), 400);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_owner').get().n, 1);
  assert.equal(db.db.prepare('SELECT workspace FROM wp_peyton_owner').get().workspace, digest);
  assert.ok(!JSON.stringify(db.log).includes(token));
});

test('owner probes write and read a single isolated slot and fail closed on a different owner or failed readback', async t => {
  const db = database(t);
  const api = cloudHandler(db, 'v1', await ownerDigest());
  const check = () => api(request(undefined, probe));
  assert.deepEqual(await read(await check()), { release: 'v1', ok: true, schema: 1, revision: 0 });
  assert.deepEqual(await read(await api(request())), { revision: 0, data: null });
  const bytes = 24576 - Buffer.byteLength(JSON.stringify(write(0, '')));
  for (let revision = 0; revision < 4; revision++) {
    const value = 'x'.repeat(bytes);
    assert.deepEqual(await read(await api(request(write(revision, value)))), write(revision + 1, value));
  }
  const snapshot = () => db.db.prepare('SELECT * FROM wp_peyton_owner').get();
  const before = snapshot();
  const first = db.db.prepare('SELECT write_tag FROM wp_peyton_probe').get().write_tag;
  assert.deepEqual(await read(await check()), { release: 'v1', ok: true, schema: 1, revision: 4 });
  assert.notEqual(db.db.prepare('SELECT write_tag FROM wp_peyton_probe').get().write_tag, first);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_probe').get().n, 1);
  assert.ok(db.log.every(([sql, args]) => Buffer.byteLength(sql + JSON.stringify(args)) < 65536));
  const options = { key: 'c'.repeat(64) };
  const misconfigured = cloudHandler(db, 'v2', await ownerDigest(options.key));
  await read(await misconfigured(request(undefined, options)), 503);
  await read(await misconfigured(request(write(4), options)), 503);
  await read(await misconfigured(request(undefined, { ...options, ...probe })), 503);
  db.db.exec('CREATE TRIGGER skip_probe BEFORE UPDATE ON wp_peyton_probe BEGIN SELECT RAISE(IGNORE); END');
  assert.deepEqual(await read(await check(), 503), { error: 'Storage unavailable' });
  assert.deepEqual(snapshot(), before);
});

const login = { path: '/api/session', method: 'POST' };
const unlock = (code, from = origin) =>
  request(
    { code },
    {
      path: '/api/unlock',
      method: 'POST',
      key: '',
      headers: from ? { Origin: from } : {}
    }
  );
const browser = (cookie, body, from = origin) =>
  request(body, {
    key: 'f'.repeat(64),
    headers: { Cookie: cookie, ...(from ? { Origin: from } : {}) }
  });
const redeem = async (api, code) => {
  const response = await api(unlock(code));
  assert.deepEqual(await read(response), { ok: true });
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /^__Host-peyton=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  return cookie.split(';')[0];
};

test('a sign-in code can be redeemed exactly once and only from this origin, without exposing long-term access', async t => {
  const db = database(t);
  const digest = await ownerDigest();
  const api = cloudHandler(db, 'v1', digest);
  const peer = cloudHandler(db, 'v2', digest);
  await read(await api(request(undefined, { ...login, key: digest })), 401);
  assert.deepEqual(db.log, []);
  for (const demo of [cloudHandler(db, 'v1'), cloudHandler(null, 'v1', digest)]) {
    await read(await demo(request(undefined, login)), 404);
    await read(await demo(unlock(token)), 404);
  }
  const { code } = await read(await api(request(undefined, login)));
  assert.match(code, /^[a-f0-9]{64}$/);
  assert.notEqual(code, token);
  await read(await api(unlock(code, null)), 403);
  await read(await api(unlock(code, origin + '.other')), 403);
  await read(await api(unlock('no')), 400);
  await read(await api(unlock(token)), 401);
  await read(await api(browser('__Host-peyton=' + code)), 401);
  const responses = await Promise.all([api(unlock(code)), peer(unlock(code))]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 401]);
  assert.equal(responses.find(r => !r.ok).headers.has('set-cookie'), false);
  const cookie = responses
    .find(r => r.ok)
    .headers.get('set-cookie')
    .split(';')[0];
  const session = cookie.split('=')[1];
  await read(await api(unlock(code)), 401);
  await read(await api(request(undefined, { ...login, key: session, headers: { Cookie: cookie } })), 401);
  await read(await api(request(undefined, { ...probe, key: session, headers: { Cookie: cookie } })), 401);
  await read(await api(browser(cookie, write(), null)), 403);
  await read(await api(browser(cookie, write(), origin + '.other')), 403);
  await read(await api(browser(cookie + '; ' + cookie)), 401);
  assert.deepEqual(await read(await peer(browser('other=x; ' + cookie, write()))), write(1));
  assert.deepEqual(await read(await api(browser(cookie, undefined, null))), write(1));
  assert.deepEqual(await read(await api(request())), write(1));
  const otherOwner = cloudHandler(db, 'v3', await ownerDigest('b'.repeat(64)));
  await read(await otherOwner(browser(cookie)), 401);
  for (const secret of [token, code, session]) assert.ok(!JSON.stringify(db.log).includes(secret));
});

test('one-minute sign-ins and 30-day sessions expire without losing owner data or exceeding 16 slots', async t => {
  const db = database(t);
  const api = cloudHandler(db, 'v1', await ownerDigest());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const issue = async () => (await read(await api(request(undefined, login)))).code;
  const expired = await issue();
  now += 60000;
  await read(await api(unlock(expired)), 401);
  const cookies = [];
  for (let i = 0; i < 16; i++) {
    cookies.push(await redeem(api, await issue()));
    now += 1000;
  }
  const codes = [];
  for (let i = 0; i < 16; i++) codes.push(await issue());
  await read(await api(request(undefined, login)), 429);
  for (const cookie of cookies) await read(await api(browser(cookie)));
  const current = await redeem(api, codes[0]);
  await read(await api(browser(cookies[0])), 401);
  await read(await api(browser(cookies[1])));
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_sessions').get().n, 16);
  await read(await api(browser(current, write())));
  now += 30 * 86400000 - 1;
  await read(await api(browser(current)));
  now++;
  await read(await api(browser(current)), 401);
  const renewed = await redeem(api, await issue());
  assert.deepEqual(await read(await api(browser(renewed))), write(1));
});

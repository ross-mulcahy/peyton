import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMembers } from '../lib/goal-cloud-members.mjs';

const origin = 'https://test.example';
const owner = 'a'.repeat(64);
const digest = value => createHash('sha256').update(value).digest('hex');
const ownerDigest = digest(owner);
const invite = (name = 'Avery', role = 'viewer') => ({ action: 'invite', name, role });
const replace = (id, name = 'Casey', role = 'editor') => ({ action: 'replace', id, name, role });
const revoke = id => ({ action: 'revoke', id });
const request = (body, headers = {}) =>
  new Request(origin + '/api/members', {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Workspace': owner, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
const browser = cookie => new Request(origin + '/api/state', { headers: { Cookie: cookie } });
async function read(response, expected = 200) {
  assert.equal(response.status, expected);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Content-Type'), /^application\/json/);
  assert.equal(response.headers.has('Access-Control-Allow-Origin'), false);
  if (expected !== 200) assert.equal(response.headers.has('Set-Cookie'), false);
  return response.json();
}
async function cookieFor(response) {
  assert.deepEqual(await read(response), { ok: true });
  const cookie = response.headers.get('Set-Cookie');
  assert.match(
    cookie,
    /^__Host-peyton-member=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000$/
  );
  return cookie.split(';')[0];
}

// Run the worker SQL on actual tables. As in production, no affected-row
// count is needed. Translate only the MySQL INSERT IGNORE modifier.
function fixture(t, all = true) {
  const db = new DatabaseSync(':memory:');
  const log = [];
  t.after(() => db.close());
  const database = {
    prepare(sql) {
      const query = db.prepare(sql.replace('INSERT IGNORE', 'INSERT OR IGNORE'));
      let args = [];
      const statement = {
        bind(...values) {
          args = values;
          log.push(values);
          return statement;
        },
        async first() {
          return query.get(...args) ?? null;
        },
        async run() {
          query.run(...args);
        },
        ...(all
          ? {
              async all() {
                return { results: query.all(...args) };
              }
            }
          : {})
      };
      return statement;
    }
  };
  const api = createMembers(database, ownerDigest);
  const manage = async (input, expected = 200, headers = {}) =>
    read(await api.manage(request(input, headers)), expected);
  return { db, log, database, api, manage };
}

test('management only accepts a direct owner capability and strict bounded inputs', async t => {
  const { db, manage, api } = fixture(t);
  for (const token of ['', ownerDigest, 'b'.repeat(64)]) {
    const headers = { 'X-Workspace': token, Cookie: '__Host-peyton=' + owner };
    await manage(undefined, 401, headers);
    await manage(invite(), 401, headers);
  }
  await manage(invite(), 403, { Origin: 'https://other.example' });
  await manage(invite(), 415, { 'Content-Type': 'text/plain' });
  await manage(invite(), 413, { 'Content-Length': '1025' });
  await manage(invite('é'.repeat(512)), 413);
  for (const body of [
    null,
    '{',
    [],
    {},
    invite(' '),
    invite('x'.repeat(65)),
    invite('a\nb'),
    invite('a\u202eb'),
    invite('Owner', 'owner'),
    { ...invite(), id: crypto.randomUUID() },
    { ...invite(), extra: true },
    replace('invalid'),
    revoke(null),
    { action: 'revoke' }
  ]) {
    const result = await manage(body, 400);
    assert.ok(!('code' in result));
  }
  await read(await api.manage(new Request(origin + '/api/members?key=' + owner)), 404);
  await read(await api.manage(new Request(origin + '/api/members', { method: 'PUT' })), 405);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n, 0);
  assert.deepEqual(await manage(), { members: [], limit: 16 });
});

test('one invite redeems exactly once across workers, cookies stay scoped, and active access is revocable', async t => {
  const { api, manage, database, log } = fixture(t);
  const peer = createMembers(database, ownerDigest);
  const wrong = createMembers(database, digest('b'.repeat(64)));
  const { member, code } = await manage(invite('  Rowan ✨  '));
  assert.equal(member.name, 'Rowan ✨');
  assert.equal(member.status, 'invited');
  assert.equal(member.role, 'viewer');
  assert.match(code, /^[a-f0-9]{64}$/);
  assert.deepEqual(await manage(), { members: [member], limit: 16 });
  await read(await wrong.unlock(code), 401);
  assert.equal(await api.role(browser('__Host-peyton-member=' + code)), null);
  const attempts = await Promise.all([api.unlock(code), peer.unlock(code)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401]);
  await read(
    attempts.find(r => !r.ok),
    401
  );
  const cookie = await cookieFor(attempts.find(r => r.ok));
  const token = cookie.split('=')[1];
  assert.equal(await peer.role(browser('other=123; ' + cookie)), 'viewer');
  assert.equal(await wrong.role(browser(cookie)), null);
  assert.equal(await api.role(browser(cookie + '; ' + cookie)), null);
  assert.equal(await api.role(browser('__Host-peyton=' + token)), null);
  assert.equal(await api.role(browser('__Host-peyton-member=' + owner)), null);
  await read(await api.unlock(token), 401);
  await read(await api.unlock(code), 401);
  await manage(invite('Escalate', 'editor'), 401, { 'X-Workspace': token, Cookie: cookie });
  const list = await manage();
  assert.equal(list.members[0].status, 'active');
  assert.deepEqual(Object.keys(list.members[0]).sort(), ['expiresAt', 'id', 'name', 'role', 'status']);
  for (const value of [code, token, owner]) assert.ok(!JSON.stringify([log, list]).includes(value));
  assert.deepEqual(await manage(revoke(member.id)), { ok: true });
  assert.equal(await peer.role(browser(cookie)), null);
  assert.deepEqual(await manage(), { members: [], limit: 16 });
});

test('stale replacements never overwrite newer grants or silently turn a viewer into an editor', async t => {
  const { api, manage } = fixture(t, false);
  const first = await manage(invite());
  const cookie = await cookieFor(await api.unlock(first.code));
  const attempts = await Promise.all(['One', 'Two'].map(name => api.manage(request(replace(first.member.id, name)))));
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409]);
  const next = await read(attempts.find(r => r.ok));
  assert.notEqual(next.member.id, first.member.id);
  assert.equal(await api.role(browser(cookie)), null);
  await manage(revoke(first.member.id), 409);
  await manage(replace(first.member.id), 409);
  assert.deepEqual((await manage()).members, [next.member]);
  const fresh = await cookieFor(await api.unlock(next.code));
  assert.equal(await api.role(browser(fresh)), 'editor');
  const third = await manage(replace(next.member.id, 'Lee', 'viewer'));
  assert.equal(await api.role(browser(fresh)), null);
  const fourth = await manage(replace(third.member.id, 'Kai', 'viewer'));
  await read(await api.unlock(third.code), 401);
  await manage(revoke(fourth.member.id));
  await read(await api.unlock(fourth.code), 401);
});

test('member slots stay bounded under simultaneous invitations and expire without evicting another person', async t => {
  const { api, manage, db } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = await manage(invite('First'));
  const cookie = await cookieFor(await api.unlock(first.code));
  const pending = await manage(invite('Pending'));
  assert.equal(Date.parse(pending.member.expiresAt), now + 600000);
  for (let i = 2; i < 15; i++) await manage(invite('Person ' + i));
  const attempts = await Promise.all(['Left', 'Right'].map(name => api.manage(request(invite(name)))));
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409]);
  assert.equal((await manage()).members.length, 16);
  now += 600000;
  await read(await api.unlock(pending.code), 401);
  assert.equal((await manage()).members[1].status, 'expired');
  await manage(invite('Extra'), 409);
  const renewed = await manage(replace(pending.member.id, 'Renewed', 'viewer'));
  assert.deepEqual((await manage()).members[1], renewed.member);
  await manage(revoke(renewed.member.id));
  const final = await manage(invite('New'));
  assert.deepEqual((await manage()).members[1], final.member);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wp_peyton_members').get().n, 16);
  now = Date.parse((await manage()).members[0].expiresAt) - 1;
  assert.equal(await api.role(browser(cookie)), 'viewer');
  now++;
  assert.equal(await api.role(browser(cookie)), null);
  assert.equal((await manage()).members[0].status, 'expired');
});

test('SQL failures never return a code, an authentication cookie or a role', async () => {
  const broken = createMembers(
    {
      prepare() {
        throw Error('private database details');
      }
    },
    ownerDigest
  );
  for (const response of [await broken.manage(request(invite())), await broken.unlock(owner)]) {
    assert.deepEqual(await read(response, 503), { error: 'Member storage unavailable' });
  }
  assert.equal(await broken.role(browser('__Host-peyton-member=' + owner)), null);
});

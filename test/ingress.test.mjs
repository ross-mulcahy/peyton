import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { ingressPlan, cloudflare, proxyConfig, publishedRelease } from '../lib/ingress.mjs';
import { guestSites } from '../lib/guest-sites.mjs';

const config = { zoneId: 'c'.repeat(32), slots: 2, address: '8.8.8.8', suffix: 'apps.example.test' };
const plan = ingressPlan(config);
const { host, name } = plan.sites[0];
const origin = 'https://' + host;
const release = 'a'.repeat(64);

test('operator plan accepts only bounded literal slots and separate site databases', () => {
  for (const field of [
    { slots: 9 },
    { slots: '2' },
    { suffix: 'localhost' },
    { suffix: 'example.test\nroot /' },
    { suffix: '*.example.net' },
    { suffix: 'a..org' },
    { suffix: '127.0.0.1' },
    { zoneId: 'x?invalid' },
    { postgres: 'false' },
    { capacity: 819 },
    { port: 4311 },
    { token: 'ignored' }
  ])
    assert.throws(() => ingressPlan({ ...config, ...field }));
  for (const address of [
    '127.0.0.1',
    '169.254.169.254',
    '10.2.3.4',
    '::1',
    '172.31.0.1',
    '224.0.0.1',
    '1.2.3.4:80',
    '192.168.1.1',
    '100.64.5.5'
  ])
    assert.throws(() => ingressPlan({ ...config, address }));
  assert.deepEqual(
    ingressPlan({ ...config, postgres: true }).sites.map(s => s.database),
    ['peyton_edge_1', 'peyton_edge_2']
  );
  const proxy = proxyConfig(plan);
  assert.match(proxy, /admin off/);
  assert.ok(proxy.includes('app-1.apps.example.test {\n  reverse_proxy 127.0.0.1:4450\n}'));
  assert.doesNotMatch(proxy, /4311|\*|token/);
});

function provider() {
  const records = [];
  const calls = [];
  const dns = cloudflare(plan, 'synthetic'.repeat(3), 'd'.repeat(32), async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, 'https://api.cloudflare.com');
    assert.equal(options.redirect, 'error');
    calls.push(options.method);
    if (options.method === 'POST') {
      const row = JSON.parse(options.body);
      records.push(row);
      return Response.json({ success: true, result: row });
    }
    assert.equal(options.method, 'GET');
    const result = records.filter(r => r.name === endpoint.searchParams.get('name'));
    return Response.json({ success: true, result, result_info: { total_count: result.length } });
  });
  return { dns, calls, records };
}

test('reconciliation preflights every slot, creates a missing record once, and reads back before success', async () => {
  const { dns, calls, records } = provider();
  await dns.preflight();
  await dns.ensure(host);
  await dns.ensure(host);
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'POST', 'GET', 'GET']);
  assert.equal(records[0].proxied, false);
  assert.equal(records[0].content, plan.address);
  assert.equal(records[0].name, host);
  await assert.rejects(dns.ensure('other.example.test'), /Unmanaged/);
  for (const edit of [{ type: 'AAAA' }, { content: '1.2.3.4' }, { proxied: true }, { comment: '' }]) {
    const original = records[0];
    records[0] = { ...original, ...edit };
    await assert.rejects(dns.ensure(host), /collision/);
    records[0] = original;
  }
  records.push(records[0]);
  await assert.rejects(dns.ensure(host), /Ambiguous/);
  assert.equal(calls.filter(s => s !== 'GET').length, 1);
});

test('truncated, ambiguous or denied DNS responses cannot cause writes', async () => {
  for (const response of [
    { success: false },
    { success: true, result: [] },
    { success: true, result: [], result_info: { total_count: 2 } }
  ]) {
    const dns = cloudflare(plan, 'synthetic'.repeat(3), 'e'.repeat(32), async (url, options) => {
      assert.equal(options.method, 'GET');
      return Response.json(response);
    });
    await assert.rejects(dns.ensure(host), /Ambiguous|failed/);
  }
});

test('require exact DNS convergence, release hash and anonymous state rejection, without accepting redirects', async () => {
  const health = { code: 200, body: JSON.stringify({ release }) };
  const check = (ips = [plan.address], result = health, status = 401) =>
    publishedRelease(
      host,
      plan.address,
      async () => ips,
      async (h, address, path) => {
        assert.equal(h, host);
        assert.equal(address, plan.address);
        if (path === '/api/health') return result;
        assert.equal(path, '/api/state');
        return { code: status, body: '' };
      }
    );
  for (const ips of [[], ['::1'], [plan.address, '::1'], ['127.0.0.1']]) await assert.rejects(check(ips), /DNS/);
  assert.equal(await check(undefined, { code: 503 }), null);
  for (const response of [
    { code: 302 },
    { code: 500 },
    { code: 200, body: '{}' },
    { code: 200, body: '{"release":"bad"}' }
  ])
    await assert.rejects(check(undefined, response));
  await assert.rejects(check(undefined, health, 200), /access/);
  assert.equal(await check(), release);
});

test('managed addresses stay hidden until fresh HTTPS proof matches the active verified release', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'peyton-ingress-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const site = join(root, name);
  const proof = join(root, 'ready.json');
  function fixture(folder, file, table, values) {
    mkdirSync(folder);
    const db = new DatabaseSync(join(folder, file));
    chmodSync(join(folder, file), 0o600);
    db.exec('CREATE TABLE ' + table);
    db.prepare('INSERT INTO ' + table.split('(')[0] + ' VALUES (?,?,?,?)').run(...values);
    db.close();
  }
  fixture(join(root, '.bindings'), 'sites.sqlite', 'slots(origin,dir,root,mode)', [origin, site, 'root', 'auto']);
  fixture(site, 'site.sqlite', 'site(id,origin,active,tracking)', [
    1,
    origin,
    release,
    JSON.stringify({ id: 'goal', rootId: 'root', runId: 'run', release, delivery: 'hash' })
  ]);
  const store = {
    get: table =>
      table === 'projects'
        ? { id: 'goal', workspace: 'personal', goalSelfHosted: true }
        : { runId: 'run', status: 'finished', delivery: { hash: 'hash' } }
  };
  const visible = () => guestSites(store, root, proof);
  assert.deepEqual(visible(), {});
  for (const [checked, hash] of [
    [Date.now() - 245000, release],
    [Date.now() + 60000, release],
    [Date.now(), 'b'.repeat(64)]
  ]) {
    writeFileSync(proof, JSON.stringify({ checked, releases: { [origin]: hash } }));
    assert.deepEqual(visible(), {});
  }
  writeFileSync(proof, JSON.stringify({ checked: Date.now(), releases: { [origin]: release } }));
  chmodSync(proof, 0o644);
  assert.deepEqual(visible(), { goal: origin });
  chmodSync(proof, 0o666);
  assert.deepEqual(visible(), {});
});

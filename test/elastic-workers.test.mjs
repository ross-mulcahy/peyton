import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpath, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:https';
import { powerConfig, powerController, powerServer, proxmoxApi } from '../lib/proxmox-workers.mjs';
import { leaseWorker } from '../lib/proxmox-lease.mjs';
import { createGoalWorkerPool, releaseHash } from '../lib/goal-worker.mjs';
import { goalWorkerRequest } from './fixtures/goal-worker-request.mjs';

const worker = { name: 'build-a', node: 'pve', id: 211, uuid: randomUUID() };
const config = { origin: 'https://pve.example.test:8006', workers: [worker], idleMinutes: 2 };
async function scratch(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pw-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function cluster() {
  let clock = 1800000000000;
  const state = {
    status: 'stopped',
    name: worker.name,
    vmid: 211,
    qmpstatus: 'running',
    pid: 45,
    uptime: 0,
    ha: { managed: 0 }
  };
  const machine = { name: worker.name, smbios1: 'uuid=' + worker.uuid };
  const calls = [];
  const api = async (path, body) => {
    if (path.includes('/tasks/')) return { status: 'stopped', exitstatus: 'OK' };
    assert.ok(path.startsWith('/nodes/pve/qemu/211/'));
    if (path.endsWith('/config?current=1') || path.endsWith('/config')) return machine;
    if (path.endsWith('/status/current')) return state;
    calls.push([path.split('/').at(-1), body]);
    const start = path.endsWith('/status/start');
    state.status = start ? 'running' : 'stopped';
    state.uptime = 0;
    return 'UPID:pve:0001:AA:BB:' + (start ? 'qmstart' : 'qmshutdown') + ':211:synthetic@pve:';
  };
  return {
    api,
    calls,
    state,
    machine,
    now: () => clock,
    advance: minutes => {
      clock += minutes * 60000;
      state.uptime += minutes * 60;
    }
  };
}

test('power mappings require trusted origins and unique explicit guest identities', () => {
  for (const edit of [
    { origin: 'http://pve' },
    { origin: 'https://x@pve' },
    { origin: 'https://pve/api' },
    { workers: [] },
    { workers: [worker, worker] },
    { idleMinutes: 0 }
  ])
    assert.throws(() => powerConfig({ ...config, ...edit }));
  for (const edit of [{ node: '..' }, { name: 'worker/path' }, { id: '211' }, { uuid: '' }])
    assert.throws(() => powerConfig({ ...config, workers: [{ ...worker, ...edit }] }));
});

test('exclusive worker lease reuses warm guest, survives restart and retires once after idle', async t => {
  const root = await scratch(t);
  const f = cluster();
  const open = () => powerController(config, f.api, join(root, 'power.sqlite'), f);
  let c = open();
  assert.equal(await c.reserve('other'), undefined);
  const a = await c.reserve(worker.name);
  assert.equal(a.cold, true);
  assert.equal(await c.reserve(worker.name), undefined);
  f.advance(5);
  await c.sweep();
  assert.deepEqual(f.calls, [['start', '']]);
  a.release(true);
  f.advance(1);
  const b = await c.reserve(worker.name);
  b.release(true);
  assert.equal(b.cold, false);
  c.close();
  c = open();
  f.advance(1);
  await c.sweep();
  assert.deepEqual(f.calls, [['start', '']]);
  f.advance(1);
  await c.sweep();
  await c.sweep();
  assert.deepEqual(f.calls, [
    ['start', ''],
    ['shutdown', 'forceStop=0&timeout=60']
  ]);
  c.close();
});

test('orphaned turns get the full execution window before any scale-in', async t => {
  const f = cluster(),
    file = join(await scratch(t), 'db');
  const c = powerController(config, f.api, file, f);
  const slot = await c.reserve(worker.name);
  slot.release(false);
  c.close();
  const restored = powerController(config, f.api, file, f);
  f.advance(32);
  await restored.sweep();
  await assert.rejects(restored.reserve(worker.name));
  assert.equal(f.calls.length, 1);
  f.advance(2);
  await restored.sweep();
  assert.equal(f.calls.at(-1)[0], 'shutdown');
  restored.close();
});

test('never powers off manually started, recycled, paused, HA or locked guests', async () => {
  for (const mode of ['manual', 'pid', 'uptime', 'uuid', 'paused', 'HA', 'lock']) {
    const f = cluster();
    if (mode === 'manual') f.state.status = 'running';
    const c = powerController(config, f.api, ':memory:', f);
    (await c.reserve(worker.name)).release(true);
    f.advance(3);
    if (mode === 'pid') f.state.pid++;
    if (mode === 'uptime') f.state.uptime = 1;
    if (mode === 'uuid') f.machine.smbios1 = 'uuid=' + randomUUID();
    if (mode === 'paused') f.state.qmpstatus = 'paused';
    if (mode === 'HA') f.state.ha.managed = 1;
    if (mode === 'lock') f.machine.lock = 'backup';
    if (['uuid', 'paused', 'HA', 'lock'].includes(mode)) await assert.rejects(c.sweep());
    else await c.sweep();
    assert.ok(!f.calls.some(([op]) => op === 'shutdown'), mode);
    c.close();
  }
});

test('a pending identity change prevents the initial power request', async () => {
  const f = cluster();
  const c = powerController(
    config,
    async (path, body) => (path.endsWith('/config') ? { ...f.machine, name: 'other' } : f.api(path, body)),
    ':memory:',
    f
  );
  await assert.rejects(c.reserve(worker.name));
  assert.deepEqual(f.calls, []);
  c.close();
});

test('failed tasks and ambiguous replies give no authority over a running guest', async () => {
  for (const fail of ['task', 'reply']) {
    const f = cluster();
    const c = powerController(
      config,
      async (path, body) => {
        if (path.includes('/tasks/')) {
          if (fail === 'task') return { status: 'stopped', exitstatus: 'error' };
          throw Error('unavailable');
        }
        return f.api(path, body);
      },
      ':memory:',
      f
    );
    await assert.rejects(c.reserve(worker.name));
    await assert.rejects(c.reserve(worker.name));
    f.advance(60);
    await c.sweep();
    assert.deepEqual(f.calls, [['start', '']]);
    c.close();
  }
});

test('pinned HTTPS API and local socket issue a lease, require a trusted certificate and reject redirects', async t => {
  const root = await scratch(t);
  const key = join(root, 'key'),
    cert = join(root, 'crt'),
    cfg = join(root, 'req.cnf');
  await writeFile(
    cfg,
    '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n'
  );
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', cfg, '-keyout', key, '-out', cert],
    { stdio: 'ignore' }
  );
  const f = cluster(),
    pem = await readFile(cert),
    token = 'synthetic@pve!pool=' + randomUUID();
  const https = createServer({ key: await readFile(key), cert: pem }, async (req, res) => {
    assert.equal(req.headers.authorization, 'PVEAPIToken=' + token);
    if (req.url.endsWith('/redirect')) return res.writeHead(302, { Location: '/api2/json/other' }).end();
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const data = await f.api(req.url.slice('/api2/json'.length), req.method === 'POST' ? payload : undefined);
    res.end(JSON.stringify({ data }));
  });
  https.listen(0, '127.0.0.1');
  await once(https, 'listening');
  t.after(() => https.close());
  const origin = 'https://127.0.0.1:' + https.address().port;
  const api = proxmoxApi(origin, pem, token);
  await assert.rejects(proxmoxApi(origin, 'bad', token)('/redirect'));
  await assert.rejects(api('/redirect'));
  const c = powerController({ ...config, origin }, api, ':memory:', f);
  const server = powerServer(c),
    path = join(root, 's');
  server.listen(path);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    c.close();
  });
  const signal = AbortSignal.timeout(10000);
  assert.equal(await leaseWorker('unknown', signal, path), null);
  assert.equal(await leaseWorker(worker.name, signal, path + '-missing'), null);
  const slot = await leaseWorker(worker.name, signal, path);
  assert.equal(slot.cold, true);
  assert.equal(await leaseWorker(worker.name, signal, path), null);
  const released = new Promise(resolve =>
    server.getConnections(function again(err, n) {
      if (!n) return resolve();
      setTimeout(() => server.getConnections(again), 5);
    })
  );
  slot.release(true);
  await released;
  f.advance(3);
  await c.sweep();
  assert.deepEqual(f.calls, [
    ['start', ''],
    ['shutdown', 'forceStop=0&timeout=60']
  ]);
});

test('power reservation follows eligibility and scanning, packs warm slots, and never retries a sent turn', async t => {
  const root = await scratch(t);
  const request = await goalWorkerRequest(root);
  let fail = false;
  const calls = [];
  const pool = createGoalWorkerPool('first,second', {
    inspect: async () => {
      calls.push('inspect');
    },
    lease: async host => {
      calls.push(host);
      return { cold: false, release: ok => calls.push(ok) };
    },
    start() {
      return spawn(process.execPath, [
        '-e',
        `
    console.log(JSON.stringify({ready:"${releaseHash()}"}));
    process.stdin.once('data',chunk=>{
      if(${fail})process.exit(1);
      const {tree}=JSON.parse(chunk);
      console.log(JSON.stringify({event:{type:'usage',text:'usage',usage:{input_tokens:2,output_tokens:2}}}));
      console.log(JSON.stringify({tree,base:tree.hash,result:{outcome:'completed'}}));
      process.stdin.destroy();
    });`
      ]);
    }
  });
  await pool({ ...request, images: ['x'] }, x => x);
  assert.deepEqual(calls, []);
  assert.equal((await pool(request, x => x)).outcome, 'completed');
  fail = true;
  await assert.rejects(
    pool(request, x => x),
    /invalid response/
  );
  assert.deepEqual(calls, ['inspect', 'first', true, 'inspect', 'first', false]);
});

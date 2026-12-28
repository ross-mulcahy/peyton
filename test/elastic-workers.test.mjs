import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpath, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:https';
import { clusterRead } from '../lib/observations.mjs';
import { powerConfig, powerController, powerServer, proxmoxApi } from '../lib/proxmox-workers.mjs';
import { leaseWorker, leaseAvailable } from '../lib/proxmox-lease.mjs';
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

test('pinned HTTPS API and local socket clone and lease a worker, require a trusted certificate and reject redirects', async t => {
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
  const f = provisionFixture(),
    pem = await readFile(cert),
    token = 'synthetic@pve!pool=' + randomUUID();
  const https = createServer({ key: await readFile(key), cert: pem }, async (req, res) => {
    assert.equal(req.headers.authorization, 'PVEAPIToken=' + token);
    if (req.url === '/api2/json/cluster/resources') {
      assert.equal(req.method, 'GET');
      return res.end(
        JSON.stringify({
          data: [
            {
              type: 'lxc',
              node: 'n1',
              vmid: 224,
              name: 'demo',
              status: 'running',
              mem: 20,
              maxmem: 80,
              tags: 'private'
            }
          ]
        })
      );
    }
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
  await assert.rejects(clusterRead(origin, 'bad', token));
  assert.deepEqual(await clusterRead(origin, pem, token), [
    { id: 'lxc-224', kind: 'lxc', name: 'demo', node: 'n1', status: 'running', cpu: null, memory: 25, disk: null }
  ]);
  const api = proxmoxApi(origin, pem, token);
  await assert.rejects(proxmoxApi(origin, 'bad', token)('/redirect'));
  await assert.rejects(api('/redirect'));
  const c = powerController({ ...cloneConfig, origin }, api, ':memory:', f);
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
  assert.equal(f.state.submissions.length, 1);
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

const template = { id: 900, name: 'base-worker', uuid: randomUUID(), storage: 'local-lvm', digest: 'a'.repeat(40) };
const automatic = { node: worker.node, id: worker.id, name: worker.name, template };
const cloneConfig = { ...config, workers: [automatic] };

function provisionFixture() {
  const f = cluster();
  const base = { name: template.name, template: 1, digest: template.digest, smbios1: 'uuid=' + template.uuid };
  const source = '/nodes/pve/qemu/900';
  const task = 'UPID:pve:0001:AA:BB:qmclone:900:synthetic@pve:';
  const state = {
    template: base,
    pending: base,
    available: '211',
    submissions: [],
    polls: 0,
    task,
    result: { status: 'stopped', exitstatus: 'OK' },
    adjust: () => {}
  };
  return {
    ...f,
    state,
    status: f.state,
    async api(path, body) {
      if (path === source + '/config?current=1') return state.template;
      if (path === source + '/config') return state.pending;
      if (path === '/cluster/nextid?vmid=211') return state.available;
      if (path === source + '/clone') {
        const params = Object.fromEntries(new URLSearchParams(body));
        state.submissions.push(params);
        state.available = null;
        f.machine.description = params.description + '\n';
        state.adjust(f);
        if (!state.task) throw Error('Connection interrupted after submit');
        return state.task;
      }
      if (path.includes('qmclone')) {
        assert.equal(path, '/nodes/pve/tasks/' + encodeURIComponent(task) + '/status');
        state.polls++;
        return state.result;
      }
      return f.api(path, body);
    }
  };
}

test('template workers require a bounded, unambiguous source and destination', () => {
  const second = { ...automatic, id: 212, name: 'build-b' };
  assert.deepEqual(powerConfig({ ...cloneConfig, workers: [automatic, second] }).workers, [automatic, second]);
  for (const value of [
    null,
    {},
    ...[
      { id: 211 },
      { name: 'build-a' },
      { name: 'bad/' },
      { id: '900' },
      { uuid: '' },
      { digest: 'invalid' },
      { storage: '/some/path' },
      { target: 'other-node' }
    ].map(t => ({ ...template, ...t }))
  ])
    assert.throws(() => powerConfig({ ...config, workers: [{ ...automatic, template: value }] }));
  for (const item of [
    { ...second, id: 900, uuid: randomUUID(), template: undefined },
    { ...second, uuid: randomUUID() },
    { ...second, uuid: template.uuid, template: undefined }
  ])
    assert.throws(() => powerConfig({ ...config, workers: [automatic, item] }));
});

test('broker full-clones once for concurrent demand, pins generated UUID, and resumes after restart', async t => {
  const f = provisionFixture(),
    file = join(await scratch(t), 'db');
  const open = () => powerController(cloneConfig, f.api, file, f);
  let c = open();
  await c.sweep();
  assert.equal(f.state.submissions.length, 0);
  const a = c.reserve(worker.name);
  assert.equal(await c.reserve(worker.name), undefined);
  const first = await a;
  first.release(true);
  assert.equal(first.cold, true);
  const marker = f.state.submissions[0].description;
  assert.match(marker, /^Peyton worker [a-f0-9-]{36}$/);
  assert.deepEqual(f.state.submissions, [
    { newid: '211', full: '1', storage: 'local-lvm', name: 'build-a', description: marker }
  ]);
  assert.equal(f.state.polls, 1);
  c.close();
  c = open();
  f.advance(3);
  await c.sweep();
  assert.equal(f.state.submissions.length, 1);
  assert.deepEqual(f.calls, [
    ['start', ''],
    ['shutdown', 'forceStop=0&timeout=60']
  ]);
  (await c.reserve(worker.name)).release(true);
  assert.equal(f.state.polls, 1);
  assert.equal(f.calls.length, 3);
  f.machine.smbios1 = 'uuid=' + randomUUID();
  await assert.rejects(c.reserve(worker.name));
  f.advance(3);
  await assert.rejects(c.sweep());
  assert.equal(f.calls.length, 3);
  c.close();
});

test('persistent reservation resumes a slow clone task without repeating the request', async t => {
  const f = provisionFixture(),
    file = join(await scratch(t), 'db');
  const open = () => powerController(cloneConfig, f.api, file, { now: f.now, pause: async () => {} });
  let c = open();
  const finished = f.state.result;
  f.state.result = { status: 'running' };
  await assert.rejects(c.reserve(worker.name));
  assert.equal(f.state.polls, 45);
  assert.deepEqual(f.calls, []);
  c.close();
  c = open();
  f.state.result = finished;
  (await c.reserve(worker.name)).release(true);
  assert.equal(f.state.submissions.length, 1);
  assert.deepEqual(f.calls, [['start', '']]);
  c.close();
});

test('refuse unsuitable templates, occupied IDs, and cancelled demand before submission', async () => {
  for (const mode of [
    'missing',
    'lock',
    'startup',
    'hook',
    'ordinary',
    'pending',
    'uuid',
    'changed',
    'taken',
    'cancelled'
  ]) {
    const f = provisionFixture(),
      c = powerController(cloneConfig, f.api, ':memory:', f);
    if (mode === 'missing') f.state.template = null;
    if (mode === 'lock') f.state.template.lock = 'backup';
    if (mode === 'startup') f.state.template.onboot = 1;
    if (mode === 'hook') f.state.template.hookscript = 'script';
    if (mode === 'ordinary') f.state.template.template = 0;
    if (mode === 'pending') f.state.pending = { ...f.state.pending, name: 'different' };
    if (mode === 'uuid') f.state.template.smbios1 = 'uuid=' + randomUUID();
    if (mode === 'changed') f.state.template.digest = 'b'.repeat(40);
    if (mode === 'taken') f.state.available = 212;
    await assert.rejects(c.reserve(worker.name, () => mode !== 'cancelled'));
    assert.deepEqual(f.state.submissions, [], mode);
    assert.deepEqual(f.calls, [], mode);
    c.close();
  }
});

test('no boot, resubmission or adoption after ambiguous response, failed task or identity conflict', async t => {
  const root = await scratch(t);
  for (const mode of [
    'lost',
    'wrong task',
    'destination task',
    'failed',
    'cloned uuid',
    'marker',
    'locked',
    'onboot',
    'running',
    'template drift'
  ]) {
    const f = provisionFixture(),
      open = () => powerController(cloneConfig, f.api, join(root, mode), f);
    if (mode === 'lost') f.state.task = null;
    if (mode === 'wrong task') f.state.task = f.state.task.replace('qmclone', 'qmstart');
    if (mode === 'destination task') f.state.task = f.state.task.replace(':900:', ':211:');
    if (mode === 'failed') f.state.result.exitstatus = 'error';
    f.state.adjust = ({ machine, state }) => {
      if (mode === 'cloned uuid') machine.smbios1 = f.state.template.smbios1;
      if (mode === 'marker') machine.description = 'other';
      if (mode === 'locked') machine.lock = 'clone';
      if (mode === 'onboot') machine.onboot = 1;
      if (mode === 'running') state.status = 'running';
      if (mode === 'template drift') f.state.template.digest = 'b'.repeat(40);
    };
    for (let i = 0; i < 2; i++) {
      const c = open();
      await assert.rejects(c.reserve(worker.name));
      c.close();
    }
    assert.equal(f.state.submissions.length, 1, mode);
    assert.deepEqual(f.calls, [], mode);
  }
});

test('pending clone pins policy and never boots on late completion after demand disappeared', async t => {
  const file = join(await scratch(t), 'db'),
    f = provisionFixture();
  let active = true;
  f.state.adjust = () => {
    active = false;
  };
  let c = powerController(cloneConfig, f.api, file, f);
  await assert.rejects(c.reserve(worker.name, () => active));
  c.close();
  c = powerController(
    { ...config, workers: [{ ...automatic, template: { ...template, storage: 'elsewhere' } }] },
    f.api,
    file,
    f
  );
  f.state.available = 211;
  await assert.rejects(c.reserve(worker.name));
  assert.equal(f.state.submissions.length, 1);
  assert.deepEqual(f.calls, []);
  c.close();
});

function fleet() {
  const workers = [
    worker,
    { ...worker, name: 'build-b', id: 212, uuid: randomUUID() },
    { ...worker, name: 'build-c', node: 'west', id: 213, uuid: randomUUID() }
  ];
  const guests = workers.map(() => cluster());
  const requests = [];
  const failures = new Set();
  const api = async (path, body) => {
    const guest = workers.find(w => path.includes('/nodes/' + w.node + '/qemu/' + w.id + '/'));
    if (!guest) {
      assert.match(path, /^\/nodes\/(pve|west)\/tasks\//);
      return { status: 'stopped', exitstatus: 'OK' };
    }
    requests.push(guest.name);
    if (failures.has(guest.node)) throw Error('node unavailable');
    const vm = guests[workers.indexOf(guest)];
    if (path.endsWith('/config') || path.endsWith('/config?current=1'))
      return { name: guest.name, smbios1: 'uuid=' + guest.uuid };
    if (path.endsWith('/status/current')) return { ...vm.state, vmid: guest.id, name: guest.name };
    const action = path.endsWith('/start') ? 'qmstart' : 'qmshutdown';
    vm.state.status = action === 'qmstart' ? 'running' : 'stopped';
    vm.state.uptime = 0;
    vm.calls.push(action);
    return 'UPID:' + guest.node + ':0001:AA:BB:' + action + ':' + guest.id + ':owner:';
  };
  const aliases = workers.map(w => w.name);
  return {
    workers,
    guests,
    aliases,
    api,
    requests,
    failures,
    now: guests[0].now,
    advance: n => guests.forEach(g => g.advance(n))
  };
}

test('node limits count concurrent reservations and interrupted leases across a broker restart', async t => {
  const f = fleet();
  const file = join(await scratch(t), 'db');
  const policy = { ...config, workers: f.workers, maxActivePerNode: 1 };
  for (const value of [0, 1.5, 17, '2', null]) assert.throws(() => powerConfig({ ...policy, maxActivePerNode: value }));
  const open = () => powerController(policy, f.api, file, f);
  const c = open();
  const [one, two, three] = await Promise.all([c.allocate(f.aliases), c.allocate(f.aliases), c.allocate(f.aliases)]);
  assert.equal(one.host, 'build-a');
  assert.equal(two.host, 'build-c');
  assert.equal(three, undefined);
  assert.equal(await c.reserve('build-b'), undefined);
  one.release(false);
  two.release(true);
  c.close();
  const recovered = open();
  const warm = await recovered.allocate(f.aliases);
  assert.equal(warm.host, 'build-c');
  assert.equal(warm.cold, false);
  assert.equal(await recovered.allocate(['build-b']), undefined);
  warm.release(true);
  f.advance(34);
  await recovered.sweep();
  assert.deepEqual(
    f.guests.map(g => g.calls),
    [['qmstart', 'qmshutdown'], [], ['qmstart', 'qmshutdown']]
  );
  recovered.close();
});

test('broker socket balances distinct nodes, packs warm guests and routes away from unreachable nodes', async t => {
  const f = fleet();
  const c = powerController({ ...config, workers: f.workers }, f.api, ':memory:', f);
  const server = powerServer(c),
    path = join(await scratch(t), 's');
  server.listen(path);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    c.close();
  });
  const signal = AbortSignal.timeout(6000);
  const reserve = hosts => leaseAvailable(hosts, signal, path);
  const settle = () =>
    new Promise(resolve =>
      server.getConnections(function again(err, n) {
        if (!n) return resolve();
        setTimeout(() => server.getConnections(again), 5);
      })
    );
  assert.equal(await reserve(['unknown', 'build-a', 'build-a']), null);
  assert.equal(await reserve(['unknown']), null);
  assert.deepEqual(f.requests, []);
  const first = await reserve(['build-b']);
  assert.equal(first.host, 'build-b');
  const next = await reserve(f.aliases);
  assert.equal(next.host, 'build-c');
  first.release(true);
  next.release(true);
  await settle();
  const warm = await reserve(f.aliases);
  assert.equal(warm.host, 'build-b');
  assert.equal(warm.cold, false);
  warm.release(true);
  await settle();
  const peer = await reserve(['build-a']);
  peer.release(true);
  await settle();
  f.failures.add('pve');
  f.requests.length = 0;
  const west = await reserve(['build-b', 'build-a', 'build-c']);
  assert.equal(west.host, 'build-c');
  assert.deepEqual(f.requests.slice(0, 2), ['build-b', 'build-c']);
  west.release(true);
  await settle();
  f.requests.length = 0;
  const repeat = await reserve(f.aliases);
  assert.equal(repeat.host, 'build-c');
  assert.ok(!f.requests.includes('build-a'));
  repeat.release(true);
  await settle();
  f.failures.clear();
  assert.equal(await reserve(['build-b']), null);
  f.advance(1);
  const again = await reserve(['build-b']);
  assert.ok(again);
  again.release(true);
  await settle();
});

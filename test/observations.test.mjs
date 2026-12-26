import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { writeFile, chmod, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import {
  observationPlan,
  clusterInventory,
  clusterRead,
  collectObservations,
  serviceRead,
  siteObservations
} from '../lib/observations.mjs';

const origin = 'https://deck.example.test';
const service = { name: 'Deck', host: 'deck.example.test', port: 4326 };
test('monitoring accepts only explicit secure sources and bounded loopback health probes', () => {
  for (const cluster of ['http://example.test', 'https://user@example.test', 'https://example.test/path'])
    assert.throws(() => observationPlan({ origin, cluster }));
  for (const services of [
    [service, service],
    [{ ...service, host: 'remote.test:42' }],
    [{ ...service, port: 4311 }],
    Array(17).fill(service)
  ])
    assert.throws(() => observationPlan({ origin, services }));
  assert.throws(() => clusterRead('http://example.test', 'bad', 'bad'));
  const row = {
    type: 'qemu',
    name: 'unit',
    node: 'n1',
    vmid: '181',
    status: 'running',
    mem: 20,
    maxmem: 40,
    cpu: 0.123,
    disk: 100,
    maxdisk: 110,
    tags: 'private'
  };
  assert.deepEqual(clusterInventory([row, { type: 'pool' }]), [
    { id: 'qemu-181', kind: 'vm', node: 'n1', name: 'unit', status: 'running', cpu: 12.3, memory: 50, disk: null }
  ]);
  assert.throws(() => clusterInventory([row, row]));
  assert.throws(() => clusterInventory([{ ...row, vmid: '../1' }]));
  assert.equal(clusterInventory([{ type: 'storage', storage: 'ssd', node: 'n2', disk: 10, maxdisk: 50 }])[0].disk, 20);
});

test('outages preserve local observations without exposing credentials, redirects or host details', async t => {
  const hash = 'a'.repeat(64);
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/health');
    if (req.headers.host === 'redirect.test') res.writeHead(302, { Location: origin });
    res.end(JSON.stringify({ release: hash, details: 'private' }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = server.address().port;
  const result = await collectObservations(
    {
      origin,
      cluster: origin,
      services: [
        { ...service, port },
        { ...service, name: 'Bad', port, host: 'redirect.test' }
      ]
    },
    () => {
      throw Error('private');
    },
    serviceRead
  );
  assert.equal(result.cluster, 'unavailable');
  assert.equal(result.resources[0].kind, 'host');
  assert.equal(result.services[0].release, hash);
  assert.equal(result.services[1].ok, false);
  assert.doesNotMatch(JSON.stringify(result), /redirect.test|private/);
});

test('snapshots are opt-in, origin scoped, private and joined with the current release only', async t => {
  const { dir } = await temporaryWorkspace(t, 'peyton-observe-');
  const root = await realpath(dir);
  const folder = join(root, 'peyton-observe-deck');
  await mkdir(folder);
  const path = join(folder, 'latest.json');
  const site = { dir: '/srv/deck', origin, pointer: () => ({ active: 'a', previous: 'b', binding: 'private' }) };
  assert.deepEqual(siteObservations(site, root), { enabled: false });
  await writeFile(
    path,
    JSON.stringify({
      origin,
      enabled: true,
      asOf: new Date().toISOString(),
      details: 'private',
      resources: [],
      services: [],
      cluster: 'unconfigured'
    }),
    { mode: 0o640 }
  );
  const feed = siteObservations(site, root);
  assert.deepEqual(feed.release, { active: 'a', previous: 'b' });
  assert.equal(siteObservations({ ...site, protection: () => ({ failed: 'b' }) }, root).release.previous, null);
  assert.doesNotMatch(JSON.stringify(feed), /private/);
  assert.throws(() => siteObservations({ ...site, origin: 'https://other.test' }, root));
  await chmod(path, 0o644);
  assert.throws(() => siteObservations(site, root));
});

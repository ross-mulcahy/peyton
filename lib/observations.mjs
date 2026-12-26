// Operator-managed, read-only host monitoring. A separate service samples
// the machine. Browser requests never initiate network or hypervisor work.
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { cpus, totalmem, freemem } from 'node:os';
import { basename, join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { request } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

const invalid = () => Error('Invalid monitoring configuration or response.');
const valid = value => {
  if (!value) throw invalid();
};
const label = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(value);
export function observationPlan({ origin, cluster = null, services = [] }) {
  const url = new URL(origin);
  valid(url.protocol === 'https:' && url.origin === origin);
  if (cluster !== null) {
    const api = new URL(cluster);
    valid(api.origin === cluster && api.protocol === 'https:');
  }
  valid(Array.isArray(services) && services.length <= 16);
  const names = new Set();
  for (const service of services) {
    valid(
      label(service.name) &&
        !names.has(service.name) &&
        label(service.host) &&
        Number.isInteger(service.port) &&
        service.port >= 1024 &&
        service.port <= 65535 &&
        ![4310, 4311].includes(service.port)
    );
    names.add(service.name);
  }
  return { origin, cluster, services };
}

function percent(n, max) {
  return Number.isFinite(n) && Number.isFinite(max) && n >= 0 && max > 0
    ? Math.min(100, Math.round((1000 * n) / max) / 10)
    : null;
}

export function clusterInventory(rows) {
  valid(Array.isArray(rows) && rows.length <= 2000);
  const seen = new Set();
  const resources = [];
  for (const row of rows) {
    if (!['node', 'qemu', 'lxc', 'storage'].includes(row?.type)) continue;
    valid(label(row.node));
    const guest = row.type === 'qemu' || row.type === 'lxc';
    const name = guest ? row.name : row.type === 'storage' ? row.storage : row.node;
    if (guest) valid(['number', 'string'].includes(typeof row.vmid) && /^[1-9][0-9]{0,8}$/.test(String(row.vmid)));
    if (row.type === 'storage') valid(label(row.storage));
    const id = guest
      ? row.type + '-' + row.vmid
      : row.type === 'storage'
        ? 'storage/' + row.node + '/' + row.storage
        : 'node/' + row.node;
    valid(!seen.has(id));
    seen.add(id);
    resources.push({
      id,
      name: label(name) ? name : id,
      node: row.node,
      kind: row.type === 'qemu' ? 'vm' : row.type,
      status: label(row.status) ? row.status : 'unknown',
      cpu: percent(row.cpu, 1),
      memory: percent(row.mem, row.maxmem),
      // A QEMU disk allocation does not indicate filesystem utilisation.
      disk: row.type === 'qemu' ? null : percent(row.disk, row.maxdisk)
    });
  }
  return resources;
}

export function clusterRead(origin, ca, token) {
  valid(new URL(origin).protocol === 'https:' && new URL(origin).origin === origin);
  valid(ca?.length && /^[\w.-]+@[\w.-]+![\w.-]+=[\w.-]{16,128}$/.test(token));
  return new Promise((resolve, reject) => {
    const req = request(
      origin + '/api2/json/cluster/resources',
      {
        ca,
        agent: false,
        rejectUnauthorized: true,
        signal: AbortSignal.timeout(8000),
        headers: { Authorization: 'PVEAPIToken=' + token }
      },
      res => {
        res.on('error', () => reject(invalid()));
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(invalid());
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          data += chunk;
          if (data.length > 2097152) res.destroy(invalid());
        });
        res.on('end', () => {
          try {
            resolve(clusterInventory(JSON.parse(data).data));
          } catch {
            reject(invalid());
          }
        });
      }
    );
    req.on('error', () => reject(invalid()));
    req.end();
  });
}

function cpuSample() {
  const totals = { idle: 0, sum: 0 };
  for (const { times } of cpus()) {
    totals.idle += times.idle;
    totals.sum += Object.values(times).reduce((a, b) => a + b, 0);
  }
  return totals;
}
async function hostSample() {
  const a = cpuSample();
  await sleep(500);
  const b = cpuSample();
  const fs = await statfs('/var/lib');
  return {
    id: 'host',
    name: 'Peyton host',
    node: 'local',
    kind: 'host',
    status: 'online',
    cpu: percent(b.sum - a.sum - (b.idle - a.idle), b.sum - a.sum),
    memory: percent(totalmem() - freemem(), totalmem()),
    disk: percent(fs.blocks - fs.bfree, fs.blocks)
  };
}

export async function collectObservations(config, readCluster, checkService) {
  const { origin, cluster, services } = observationPlan(config);
  const [host, guests, checks] = await Promise.all([
    hostSample(),
    cluster
      ? Promise.resolve()
          .then(() => readCluster(cluster))
          .catch(() => null)
      : null,
    Promise.all(
      services.map(async ({ name, port, host }) => {
        const start = Date.now();
        try {
          const release = await checkService(port, host);
          valid(typeof release === 'string' && /^[a-f0-9]{64}$/.test(release));
          return { name, ok: true, release, latencyMs: Math.max(0, Date.now() - start) };
        } catch {
          return { name, ok: false, release: null, latencyMs: null };
        }
      })
    )
  ]);
  return {
    origin,
    enabled: true,
    asOf: new Date().toISOString(),
    cluster: !cluster ? 'unconfigured' : guests ? 'connected' : 'unavailable',
    resources: [host, ...(guests ?? [])],
    services: checks
  };
}

export function siteObservations(site, base = '/run') {
  const name = basename(site.dir);
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(name)) return { enabled: false };
  const file = join(base, 'peyton-observe-' + name, 'latest.json');
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return { enabled: false };
  valid(st.isFile() && st.nlink === 1 && !(st.mode & 0o027) && st.size <= 1048576 && realpathSync(file) === file);
  const sample = JSON.parse(readFileSync(file, 'utf8'));
  valid(sample.origin === site.origin && sample.enabled === true && Number.isFinite(Date.parse(sample.asOf)));
  const { active, previous } = site.pointer();
  return {
    enabled: true,
    asOf: sample.asOf,
    cluster: sample.cluster,
    resources: sample.resources,
    services: sample.services,
    // A quarantined release must not appear as a usable rollback target.
    release: { active, previous: site.protection?.().failed === previous ? null : previous }
  };
}

// Restrict probes to the local Peyton health contract. No redirects, user
// input, shared connection pool or arbitrary response bodies in observations.
export function serviceRead(port, host) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        headers: { Host: host },
        port,
        path: '/api/health',
        agent: false,
        signal: AbortSignal.timeout(3000)
      },
      res => {
        res.on('error', () => reject(invalid()));
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(invalid());
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          data += chunk;
          if (data.length > 4096) res.destroy(invalid());
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data).release);
          } catch {
            reject(invalid());
          }
        });
      }
    );
    req.on('error', () => reject(invalid()));
    req.end();
  });
}

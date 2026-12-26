// Isolated power broker. It has no project data, SSH identity or model login.
// The only client input is one alias. Power targets come from the operator.
import { request } from 'node:https';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { provisioning, validTemplate } from './proxmox-provision.mjs';

const invalid = () => Error('Proxmox worker identity, state or task was not verified.');
const name = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function powerConfig({ origin, idleMinutes = 10, workers }) {
  const url = new URL(origin);
  if (
    url.protocol !== 'https:' ||
    origin !== url.origin ||
    !Number.isInteger(idleMinutes) ||
    idleMinutes < 2 ||
    idleMinutes > 240 ||
    !Array.isArray(workers) ||
    !workers.length ||
    workers.length > 16 ||
    workers.some(
      w =>
        !w ||
        ![w.name, w.node].every(v => typeof v === 'string' && name.test(v)) ||
        !Number.isInteger(w.id) ||
        w.id < 100 ||
        w.id > 999999999 ||
        (w.template !== undefined ? !validTemplate(w, workers) : typeof w.uuid !== 'string' || !uuid.test(w.uuid))
    ) ||
    ['name', 'id', 'uuid'].some(k => {
      const values = workers.filter(w => w[k] !== undefined).map(w => String(w[k]).toLowerCase());
      return new Set(values).size !== values.length;
    })
  )
    throw invalid();
  return { origin, idleMinutes, workers };
}

export function proxmoxApi(origin, ca, token) {
  if (!ca.length || !/^[\w.-]+@[\w.-]+![\w.-]+=[\w.-]{16,128}$/.test(token)) throw invalid();
  return (path, body = undefined) =>
    new Promise((resolve, reject) => {
      const req = request(
        origin + '/api2/json' + path,
        {
          method: body === undefined ? 'GET' : 'POST',
          ca,
          rejectUnauthorized: true,
          agent: false,
          signal: AbortSignal.timeout(8000),
          headers: { Authorization: 'PVEAPIToken=' + token, 'Content-Type': 'application/x-www-form-urlencoded' }
        },
        res => {
          if (res.statusCode !== 200) {
            res.destroy();
            return reject(invalid());
          }
          let data = '';
          res.setEncoding('utf8');
          res.on('error', () => reject(invalid()));
          res.on('data', chunk => {
            data += chunk;
            if (data.length > 131072) res.destroy(invalid());
          });
          res.on('end', () => {
            try {
              resolve(JSON.parse(data).data);
            } catch {
              reject(invalid());
            }
          });
        }
      );
      req.on('error', () => reject(invalid()));
      req.end(body);
    });
}

// Persist boot ownership only after a successful qmstart task, with evidence
// of the actual QEMU process. Never adopt a guest that was already running.
export function powerController(config, api, file, { now = Date.now, pause = sleep } = {}) {
  const { origin, idleMinutes, workers } = powerConfig(config);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS leases (target TEXT PRIMARY KEY, receipt TEXT NOT NULL)');
  const read = db.prepare('SELECT receipt FROM leases WHERE target=?');
  const write = db.prepare('INSERT OR REPLACE INTO leases VALUES (?,?)');
  const remove = db.prepare('DELETE FROM leases WHERE target=?');
  const provision = provisioning(db, origin, api, workers);
  const slots = new Map(
    workers.map(worker => {
      const { node, id, name, uuid } = worker;
      const target = JSON.stringify([origin, node, id, name, uuid]);
      const path = '/nodes/' + node + '/qemu/' + id;
      const get = () => JSON.parse(String(read.get(target)?.receipt ?? 'null'));
      const save = data => (data ? write.run(target, JSON.stringify(data)) : remove.run(target));
      const identity = config => {
        if (clone) return clone.identity(config);
        if (
          config.name !== name ||
          config.template ||
          config.lock ||
          !String(config.smbios1)
            .toLowerCase()
            .split(',')
            .includes('uuid=' + uuid.toLowerCase())
        )
          throw invalid();
      };
      const status = async () => {
        // A stopped guest can have a different identity pending for its
        // next boot. Never act on that guest using its old settings.
        identity(await api(path + '/config?current=1'));
        identity(await api(path + '/config'));
        const s = await api(path + '/status/current');
        if (
          String(s.vmid) !== String(id) ||
          s.name !== name ||
          s.lock ||
          s.template ||
          s.ha?.managed ||
          !['running', 'stopped'].includes(s.status) ||
          (s.status === 'running' &&
            (s.qmpstatus !== 'running' ||
              !(Number.isSafeInteger(s.pid) && s.pid > 0) ||
              !(Number.isSafeInteger(s.uptime) && s.uptime >= 0)))
        )
          throw invalid();
        return s;
      };
      const complete = async (upid, action, taskId = id) => {
        const fields = typeof upid === 'string' ? upid.split(':') : [];
        if (
          fields[0] !== 'UPID' ||
          fields[1] !== node ||
          fields[5] !== action ||
          fields[6] !== String(taskId) ||
          upid.length > 512
        )
          throw invalid();
        for (let i = 0; i < (action === 'qmshutdown' ? 75 : 45); i++) {
          const result = await api('/nodes/' + node + '/tasks/' + encodeURIComponent(upid) + '/status');
          if (result.status === 'stopped' && result.exitstatus === 'OK') return;
          if (result.status !== 'running') throw invalid();
          await pause(1000);
        }
        throw invalid();
      };
      const clone = worker.template && provision(worker, complete);
      const bootTime = s => now() - 1000 * s.uptime;
      const matches = (lease, s) => lease?.pid === s.pid && Math.abs(lease.bootTime - bootTime(s)) < 10000;
      let busy = false;
      const reserve = async interested => {
        if (busy) return;
        busy = true;
        try {
          let lease = get();
          if (lease?.protectedUntil > now()) throw invalid();
          await clone?.ensure(interested);
          let s = await status();
          if (!interested()) throw invalid();
          const cold = s.status === 'stopped';
          if (cold) {
            const started = now();
            save({ protectedUntil: started + 120000 });
            await complete(await api(path + '/status/start', ''), 'qmstart');
            s = await status();
            if (s.status !== 'running' || bootTime(s) < started - 10000) throw invalid();
            lease = { pid: s.pid, bootTime: bootTime(s) };
          } else if (!matches(lease, s)) lease = null;
          // A broker restart or unexpected disconnect cannot retire a running
          // turn. The guest enforces 30 minutes per execution plus setup time.
          save({ ...lease, protectedUntil: now() + 33 * 60000 });
          let done = false;
          return {
            cold,
            release(clean) {
              if (done) return;
              done = true;
              try {
                if (clean) save(lease?.pid ? { pid: lease.pid, bootTime: lease.bootTime, idleSince: now() } : null);
              } finally {
                busy = false;
              }
            }
          };
        } catch (error) {
          busy = false;
          throw error;
        }
      };
      const retire = async () => {
        if (busy) return;
        const lease = get();
        if (!lease || (lease.protectedUntil ?? lease.idleSince + idleMinutes * 60000) > now()) return;
        busy = true;
        try {
          if (!lease.pid) {
            save(null);
            return;
          }
          const s = await status();
          // Clear ownership before the non-idempotent request. An ambiguous
          // outcome never authorizes a second shutdown of a later boot.
          if (s.status === 'running' && matches(lease, s)) {
            save({ protectedUntil: now() + 120000 });
            await complete(await api(path + '/status/shutdown', 'forceStop=0&timeout=60'), 'qmshutdown');
            if ((await status()).status !== 'stopped') throw invalid();
          }
          save(null);
        } finally {
          busy = false;
        }
      };
      return [name, { reserve, retire }];
    })
  );
  return {
    reserve: (alias, interested = () => true) => slots.get(alias)?.reserve(interested),
    sweep: () => Promise.all([...slots.values()].map(s => s.retire())),
    close: () => db.close()
  };
}

export function powerServer(controller) {
  const server = createServer(socket => {
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let lease,
      waiting = false,
      buffer = '';
    socket.once('close', () => lease?.release(false));
    socket.on('data', chunk => {
      buffer += chunk;
      if (waiting || buffer.length > 64) return socket.destroy();
      if (!buffer.includes('\n')) return;
      if (lease) {
        lease.release(buffer === 'release\n');
        return socket.destroy();
      }
      const alias = buffer.slice(0, -1);
      if (!name.test(alias)) return socket.destroy();
      buffer = '';
      waiting = true;
      socket.setTimeout(32 * 60000);
      Promise.resolve(controller.reserve(alias, () => !socket.destroyed))
        .then(slot => {
          if (!slot) return socket.destroy();
          if (socket.destroyed) return slot.release(true);
          waiting = false;
          lease = slot;
          socket.write(slot.cold ? 'cold\n' : 'ready\n');
        })
        .catch(() => {
          console.warn('Worker power check failed for ' + alias);
          socket.destroy();
        });
    });
  });
  server.maxConnections = 32;
  return server;
}

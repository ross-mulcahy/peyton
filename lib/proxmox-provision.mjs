import { randomUUID } from 'node:crypto';

const alias = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const invalid = () => Error('Proxmox template or provisioned guest was not verified.');
const flag = value => value === true || value === 1;
const enabled = value => ![0, false, undefined].includes(value);

function machineUUID(config) {
  const fields = String(config.smbios1)
    .toLowerCase()
    .split(',')
    .filter(s => s.startsWith('uuid='));
  const value = fields[0]?.slice(5);
  if (fields.length !== 1 || !uuid.test(value)) throw invalid();
  return value;
}

export function validTemplate(worker, workers) {
  const t = worker.template;
  return (
    t &&
    worker.uuid === undefined &&
    Object.keys(t).every(k => ['id', 'name', 'uuid', 'digest', 'storage'].includes(k)) &&
    Number.isInteger(t.id) &&
    t.id >= 100 &&
    t.id <= 999999999 &&
    typeof t.name === 'string' &&
    alias.test(t.name) &&
    typeof t.uuid === 'string' &&
    uuid.test(t.uuid) &&
    typeof t.storage === 'string' &&
    /^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/.test(t.storage) &&
    typeof t.digest === 'string' &&
    /^[a-f0-9]{40}$/.test(t.digest) &&
    workers.every(
      w =>
        w?.id !== t.id &&
        String(w?.name).toLowerCase() !== t.name.toLowerCase() &&
        String(w?.uuid).toLowerCase() !== t.uuid.toLowerCase()
    )
  );
}

// A clone is durable infrastructure. Write a reservation before issuing a
// non-idempotent request. Reconnect to a known Proxmox task after a restart.
// A lost submission reply or a failed clone never permits blind resubmission.
export function provisioning(db, origin, api, workers) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS clones (slot TEXT PRIMARY KEY, policy TEXT NOT NULL, marker TEXT NOT NULL, task TEXT, uuid TEXT UNIQUE)'
  );
  const find = db.prepare('SELECT * FROM clones WHERE slot=?');
  const reserve = db.prepare('INSERT INTO clones(slot,policy,marker) VALUES(?,?,?)');
  const submitted = db.prepare('UPDATE clones SET task=? WHERE slot=? AND task IS NULL');
  const commissioned = db.prepare('UPDATE clones SET uuid=? WHERE slot=? AND uuid IS NULL');
  return (worker, complete) => {
    const { node, id, name, template: t } = worker;
    const slot = JSON.stringify([origin, id]);
    const policy = JSON.stringify([node, name, t.id, t.name, t.uuid, t.digest, t.storage]);
    const source = '/nodes/' + node + '/qemu/' + t.id;
    const path = '/nodes/' + node + '/qemu/' + id;
    const validateTemplate = async () => {
      for (const suffix of ['/config?current=1', '/config']) {
        const c = await api(source + suffix);
        if (
          c.name !== t.name ||
          c.digest !== t.digest ||
          !flag(c.template) ||
          c.lock ||
          c.hookscript ||
          enabled(c.onboot) ||
          machineUUID(c) !== t.uuid.toLowerCase()
        )
          throw invalid();
      }
    };
    const match = (record, c) => {
      if (
        !record ||
        record.policy !== policy ||
        !record.uuid ||
        c.name !== name ||
        c.lock ||
        enabled(c.template) ||
        enabled(c.onboot) ||
        c.hookscript ||
        c.description?.trimEnd() !== record.marker ||
        machineUUID(c) !== record.uuid
      )
        throw invalid();
    };
    return {
      identity(c) {
        match(find.get(slot), c);
      },
      async ensure(interested) {
        let record = find.get(slot);
        if (!record) {
          await validateTemplate();
          if (String(await api('/cluster/nextid?vmid=' + id)) !== String(id)) throw invalid();
          const marker = 'Peyton worker ' + randomUUID();
          const body = new URLSearchParams({
            newid: String(id),
            name,
            storage: t.storage,
            full: '1',
            description: marker
          });
          if (!interested()) throw invalid();
          reserve.run(slot, policy, marker);
          const task = await api(source + '/clone', body.toString());
          if (typeof task !== 'string' || task.length > 512 || submitted.run(task, slot).changes !== 1) throw invalid();
          record = find.get(slot);
        }
        if (record.policy !== policy || !record.task) throw invalid();
        if (record.uuid) return;
        // Proxmox associates qmclone with the source VMID. The new VM
        // receives a fresh SMBIOS UUID, which is pinned before first boot.
        await complete(record.task, 'qmclone', t.id);
        await validateTemplate();
        const current = await api(path + '/config?current=1');
        const fresh = machineUUID(current);
        if (workers.some(w => (w.uuid ?? w.template.uuid).toLowerCase() === fresh)) throw invalid();
        const candidate = { ...record, uuid: fresh };
        match(candidate, current);
        match(candidate, await api(path + '/config'));
        const state = await api(path + '/status/current');
        if (
          state.status !== 'stopped' ||
          state.name !== name ||
          String(state.vmid) !== String(id) ||
          state.lock ||
          state.ha?.managed ||
          enabled(state.template)
        )
          throw invalid();
        if (commissioned.run(fresh, slot).changes !== 1) throw invalid();
      }
    };
  };
}

import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { guestRoot } from './guest.mjs';
import { goalSnapshot } from './preview.mjs';

const validId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const stale = () => Error('Expected one continuous, verified Personal web delivery chain. No changes were made.');

// Resolve the complete branch in one read-only SQLite statement. Only the
// operator binding can authorize a chain. A sibling release, missing
// ancestor or modified receipt never selects a winner by timestamp.
function selection(db, rootId, prior) {
  if (!validId(rootId) || (prior && prior.rootId !== rootId)) throw stale();
  const projects = new Map();
  const children = new Map();
  const rows = db
    .prepare(
      `SELECT p.id,p.data,s.data AS mission FROM projects p
    LEFT JOIN local_settings s ON s.id='autopilot:'||p.id
    WHERE json_extract(p.data,'$.workspace')='personal'
    AND json_extract(p.data,'$.goalProject')=1`
    )
    .all();
  for (const row of rows) {
    const project = JSON.parse(row.data),
      mission = JSON.parse(row.mission);
    if (
      project.goalHandedOff ||
      project.deletedAt ||
      project.restoredAt ||
      project.goalCloud ||
      project.goalSelfHosted !== true
    )
      continue;
    if (project.id !== row.id) throw stale();
    const entry = { project, mission };
    projects.set(project.id, entry);
    if (mission?.status === 'finished' && project.previousProjectId) {
      const ids = children.get(project.previousProjectId) ?? [];
      ids.push(project.id);
      children.set(project.previousProjectId, ids);
    }
  }
  let id = rootId;
  const seen = new Set();
  for (;;) {
    const item = projects.get(id);
    if (
      !item ||
      !validId(id) ||
      seen.has(id) ||
      item.project.goalWeb !== true ||
      item.project.goalProject !== true ||
      item.project.goalPersistent !== true ||
      item.project.goalApi !== true
    )
      throw stale();
    if (id === rootId && item.project.previousProjectId) throw stale();
    const { mission } = item;
    if (id === rootId && !prior && mission?.status !== 'finished') return null;
    if (mission?.status !== 'finished' || mission.projectId !== id || !mission.delivery?.hash) throw stale();
    if (prior?.id === id && (prior.delivery !== mission.delivery.hash || prior.runId !== mission.runId)) throw stale();
    seen.add(id);
    const next = children.get(id) ?? [];
    if (!next.length) {
      if (prior && !seen.has(prior.id)) throw stale();
      return { id, rootId, delivery: mission.delivery.hash, runId: mission.runId };
    }
    if (next.length !== 1 || projects.get(next[0]).project.initialTree !== mission.delivery.hash) throw stale();
    id = next[0];
  }
}

// Only the coordinator writes this registry. Serialize site timers while
// selecting roots, then commit ownership BEFORE scanning or switching sites.
// A failed build never frees a hostname for an unrelated future customer.
function claim(site, source, mode) {
  const folder = join(dirname(site.dir), '.bindings');
  mkdirSync(folder, { mode: 0o700, recursive: true });
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077 || realpathSync(folder) !== folder)
    throw stale();
  const file = join(folder, 'sites.sqlite');
  try {
    writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const entry = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (!entry && suffix) continue;
    if (!entry?.isFile() || entry.uid !== process.getuid() || entry.nlink !== 1 || entry.mode & 0o077) throw stale();
  }
  const registry = new DatabaseSync(file, { timeout: 5000 });
  try {
    registry.exec(`PRAGMA trusted_schema = OFF; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS slots(
        dir TEXT PRIMARY KEY, origin TEXT NOT NULL UNIQUE, mode TEXT NOT NULL,
        armed INTEGER NOT NULL, boundary INTEGER NOT NULL, root TEXT UNIQUE
      )`);
    const expected = site.pointer();
    const saved = JSON.parse(expected.binding);
    const prior = JSON.parse(expected.tracking);
    if (mode !== 'auto') selection(source, mode, prior);
    const entry = registry.prepare('SELECT * FROM slots WHERE dir=?');
    let slot = entry.get(site.dir);
    if (!slot) {
      if (saved || prior || (mode === 'auto' && expected.active)) throw stale();
      if (mode !== 'auto' && registry.prepare('SELECT 1 FROM slots WHERE root=?').get(mode))
        throw Error('Project already bound to another site.');
      const last = source.prepare('SELECT COALESCE(MAX(rowid),0) AS boundary FROM projects').get().boundary;
      registry
        .prepare('INSERT INTO slots VALUES (?,?,?,?,?,?)')
        .run(site.dir, site.origin, mode, Date.now(), last, mode === 'auto' ? null : mode);
      slot = entry.get(site.dir);
    }
    if (
      slot.origin !== site.origin ||
      slot.mode !== mode ||
      (saved && (saved.mode !== mode || saved.dir !== site.dir || (saved.rootId && saved.rootId !== slot.root)))
    )
      throw stale();
    if (!slot.root) {
      const owned = registry.prepare('SELECT 1 FROM slots WHERE root=?');
      const candidates = source
        .prepare(
          `SELECT p.id,p.data FROM projects p
        JOIN local_settings s ON s.id='autopilot:'||p.id
        WHERE p.rowid>? AND json_extract(p.data,'$.goalSelfHosted')=1
        AND json_extract(s.data,'$.status')='finished'
        AND json_extract(s.data,'$.projectId')=p.id
        AND length(json_extract(s.data,'$.delivery.hash'))=64
        ORDER BY p.rowid`
        )
        .all(slot.boundary);
      for (const row of candidates) {
        const p = JSON.parse(String(row.data));
        const at = Date.parse(p.createdAt);
        if (
          !validId(p.id) ||
          row.id !== p.id ||
          !(at > Number(slot.armed) && at <= Date.now()) ||
          p.previousProjectId ||
          p.goalImported ||
          p.goalHandedOff ||
          p.deletedAt ||
          p.restoredAt ||
          p.workspace !== 'personal' ||
          p.goalCloud ||
          p.goalSelfHosted !== true ||
          p.goalPersistent !== true ||
          p.goalProject !== true ||
          p.goalApi !== true ||
          p.goalWeb !== true ||
          owned.get(p.id)
        )
          continue;
        registry.prepare('UPDATE slots SET root=? WHERE dir=?').run(p.id, site.dir);
        slot.root = p.id;
        break;
      }
    }
    registry.exec('COMMIT');
    // A restart after the registry commit can repair a lagging site receipt.
    if (!saved || saved.rootId !== slot.root) site.bind(expected, { mode, dir: site.dir, rootId: slot.root });
    return slot.root;
  } finally {
    registry.close();
  }
}

export async function syncSite(site, mode, workspace = guestRoot) {
  const path = join(workspace, 'data', 'peyton.sqlite');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path || stat.uid !== process.getuid()) throw stale();
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    const read = sql => {
      const statement = db.prepare(sql);
      return key => JSON.parse(String(statement.get(key)?.data ?? 'null'));
    };
    const get = read('SELECT data FROM projects WHERE id=?');
    const mission = read('SELECT data FROM local_settings WHERE id=?');
    const app = {
      goalRoot: join(workspace, 'builds'),
      store: { get: (_table, id) => get(id) },
      autopilot: { status: id => mission('autopilot:' + id) }
    };
    const rootId = claim(site, db, mode);
    if (!rootId) return { waiting: true };
    const expected = site.pointer();
    const prior = JSON.parse(expected.tracking);
    const latest = selection(db, rootId, prior);
    if (!latest) return { waiting: true };
    if (prior && prior.release !== expected.active) {
      // Manual rollbacks stay paused. Recovery may advance only to a new
      // verified descendant. publish() also rejects quarantined web bytes.
      if (prior.id === latest.id || prior.release !== expected.previous || prior.release !== site.protection().failed)
        return { paused: true };
    }
    const same = () => JSON.stringify(selection(db, rootId, prior)) === JSON.stringify(latest);
    if (prior?.id === latest.id) return { unchanged: true };
    // Scan exactly the captured, verified bytes. Check the branch and
    // recapture the full delivery after Gitleaks, before changing pointers.
    const snapshot = () => goalSnapshot(app, latest.id, { workspace: 'personal' });
    const { files, current } = await snapshot();
    if (!current() || !same()) throw stale();
    const verify = async () => {
      await snapshot();
      if (!current() || !same()) throw stale();
    };
    return await site.publish(files, expected, latest, verify);
  } finally {
    db.close();
  }
}

import { DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

function read(path, query) {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    realpathSync(path) !== path
  )
    throw Error('Invalid site database.');
  const db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    return db.prepare(query).all();
  } finally {
    db.close();
  }
}

// A site timer writes independently of the board. Read the active release
// when the board refreshes, never exporting the registry or any owner material.
export function guestSites(store, base = '/var/lib/peyton-sites') {
  const sites = {};
  let slots;
  try {
    slots = read(
      join(base, '.bindings', 'sites.sqlite'),
      'SELECT origin,dir,root FROM slots WHERE root IS NOT NULL LIMIT 128'
    );
  } catch {
    return sites;
  }
  for (const { origin, dir, root } of slots) {
    try {
      if (dirname(dir) !== base || new URL(origin).origin !== origin || !origin.startsWith('https://')) continue;
      const [site] = read(join(dir, 'site.sqlite'), 'SELECT origin,active,tracking FROM site WHERE id=1');
      const receipt = JSON.parse(String(site.tracking));
      if (
        !receipt ||
        site.origin !== origin ||
        root !== receipt.rootId ||
        !receipt.release ||
        site.active !== receipt.release
      )
        continue;
      const project = store.get('projects', receipt.id);
      const mission = store.get('local_settings', 'autopilot:' + receipt.id);
      if (
        project.workspace !== 'personal' ||
        !project.goalSelfHosted ||
        project.deletedAt ||
        project.restoredAt ||
        mission.status !== 'finished' ||
        mission.runId !== receipt.runId ||
        !mission.delivery?.hash ||
        mission.delivery.hash !== receipt.delivery
      )
        continue;
      sites[project.id] = origin;
    } catch {
      // A busy or unavailable site must not block other builds.
    }
  }
  return sites;
}

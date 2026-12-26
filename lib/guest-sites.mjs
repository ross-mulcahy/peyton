import { DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

function ingressReleases(file) {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 8192 || info.mode & 0o022 || info.nlink !== 1) return {};
    const { checked, releases } = JSON.parse(readFileSync(file, 'utf8'));
    const elapsed = Date.now() - checked;
    if (Number.isSafeInteger(checked) && elapsed >= 0 && elapsed <= 240000 && releases) return releases;
  } catch {
    // Missing until DNS propagation and certificate issuance finish.
  }
  return {};
}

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
export function guestSites(store, base = '/var/lib/peyton-sites', ingress = '/run/peyton-ingress/ready.json') {
  const sites = {};
  let releases;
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
      if (/^peyton-ingress-[1-8]$/.test(basename(dir))) {
        releases ??= ingressReleases(ingress);
        if (releases[origin] !== site.active) continue;
      }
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

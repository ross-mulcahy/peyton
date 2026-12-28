import { saveOutcome, journeyOutcome } from './hosted-outcomes.mjs';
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

function read(path, query, measureAt = undefined) {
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
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    const rows = db.prepare(query).all();
    if (measureAt !== undefined && rows.length === 1)
      Object.assign(rows[0], {
        outcome: saveOutcome(db, rows[0], measureAt),
        journey: journeyOutcome(db, rows[0], measureAt)
      });
    return rows;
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

// An automatic rollback deliberately leaves the failed build's tracking
// receipt intact. Never infer an incident from a manual pointer mismatch.
export function recoveryReports(base = '/var/lib/peyton-sites', now = Date.now()) {
  const reports = new Map();
  let slots;
  try {
    slots = read(
      join(base, '.bindings', 'sites.sqlite'),
      'SELECT origin,dir,root FROM slots WHERE root IS NOT NULL LIMIT 128'
    );
  } catch {
    return reports;
  }
  for (const { origin, dir, root } of slots) {
    try {
      if (dirname(dir) !== base || !String(origin).startsWith('https://')) continue;
      const [site] = read(
        join(dir, 'site.sqlite'),
        'SELECT s.origin,s.active,s.previous,s.tracking,s.binding,r.data FROM site s JOIN recovery r ON r.id=1 WHERE s.id=1',
        now
      );
      const receipt = JSON.parse(String(site.tracking)),
        binding = JSON.parse(String(site.binding)),
        health = JSON.parse(String(site.data));
      const elapsed = now - Date.parse(health.at);
      if (
        site.origin !== origin ||
        binding.dir !== dir ||
        binding.rootId !== root ||
        root !== receipt.rootId ||
        !(elapsed >= 0 && elapsed <= 300000) ||
        health.active !== site.active ||
        ![site.active, receipt.release].every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x))
      )
        continue;
      const reverted =
        site.active !== receipt.release && site.previous === receipt.release && health.failed === receipt.release;
      if (!reverted && site.active !== receipt.release) continue;
      const defect = reason => ['javascript', 'empty_page', 'missing_script'].includes(reason);
      const confirmed = !health.manual && health.failures >= 2 && defect(health.reason);
      const status =
        reverted && defect(health.failureReason) && ['healthy', 'rolled_back'].includes(health.status)
          ? 'rolled_back'
          : health.status;
      if (
        !['healthy', 'suspect', 'unavailable', 'rolled_back', 'blocked', 'waiting'].includes(status) ||
        (!reverted && status === 'rolled_back')
      )
        continue;
      const pending = health.candidate;
      if (pending && pending.rootId === root && !health.manual && (reverted || health.incident === site.active)) {
        const held = pending.state === 'held';
        reports.set(root, {
          id: pending.id,
          runId: pending.runId,
          hash: pending.delivery,
          status: held ? 'blocked' : 'waiting',
          phase: held ? 'held' : 'verifying',
          confirmed: false,
          defect: null,
          at: health.at
        });
        continue;
      }
      const phase =
        status === 'rolled_back' || confirmed
          ? 'incident'
          : health.confirmations === 2 && health.proved === site.active
            ? 'resolved'
            : health.confirmations !== undefined
              ? 'verifying'
              : null;
      reports.set(root, {
        id: receipt.id,
        runId: receipt.runId,
        hash: receipt.delivery,
        status: phase === 'verifying' && status === 'healthy' ? 'waiting' : status,
        phase,
        ...((site.outcome || site.journey) &&
        status === 'healthy' &&
        !reverted &&
        !health.manual &&
        phase !== 'verifying' &&
        health.proved === site.active
          ? { ...(site.outcome && { outcome: site.outcome }), ...(site.journey && { journey: site.journey }) }
          : {}),
        confirmed,
        defect: reverted ? health.failureReason : confirmed ? health.reason : null,
        at: health.at
      });
    } catch {
      /* Old, busy or unverified sites never trigger a build. */
    }
  }
  return reports;
}

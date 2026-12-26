import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, realpath, rm, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { cloudBundle, inspectVersion, probeCloud, publishVersion, spacefastClient, validUrl } from './goal-cloud.mjs';
import { goalSnapshot } from './preview.mjs';
import { fail, now } from './store.mjs';

const stale = () => fail('The checked site, version or release has changed. No deployment authorized.', 409);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const cleanId = id => typeof id === 'string' && /^[a-z0-9-]{1,80}$/.test(id);
const stateKey = id => 'autopilot:' + id;

// Never include an owner key in a project, prompt, deployment bundle, URL,
// receipt or a portable backup. An update must retain its original identity.
export async function ownerKey(dataDir, id, create = false) {
  if (!cleanId(id)) throw stale();
  const folder = join(await realpath(dataDir), 'goal-owners');
  if (create) await mkdir(folder, { recursive: true, mode: 0o700 });
  if ((await realpath(folder)) !== folder) throw stale();
  const file = await open(
    join(folder, id),
    create ? 'wx' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > 64) throw stale();
    if (create) {
      const key = randomBytes(32).toString('hex');
      await file.writeFile(key);
      await file.sync();
      return key;
    }
    const key = await file.readFile('utf8');
    if (!/^[a-f0-9]{64}$/.test(key)) throw stale();
    return key;
  } finally {
    await file.close();
  }
}

export function productionRelease(app, id, status = 'live') {
  if (!cleanId(id)) throw stale();
  const project = app.store.get('projects', id);
  const mission = app.autopilot.status(id);
  const cloud = mission?.cloud;
  if (
    project.deletedAt ||
    project.restoredAt ||
    !project.goalPersistent ||
    project.workspace !== 'personal' ||
    !project.goalCloud ||
    !project.goalWeb ||
    !project.goalProject ||
    !cleanId(project.cloudRoot) ||
    mission?.status !== 'finished' ||
    cloud?.status !== status ||
    cloud?.hash !== mission.delivery?.hash ||
    !validUrl(cloud.url) ||
    !/^spc_[a-zA-Z0-9_-]+$/.test(cloud.spaceId) ||
    !/^ver_[a-zA-Z0-9_-]+$/.test(cloud.versionId) ||
    cloud.team !== project.cloudTeam ||
    cloud.root !== project.cloudRoot
  )
    throw stale();
  return { project, mission, cloud };
}

async function remote(run, receipt) {
  const live = await inspectVersion(run, receipt.team, receipt.spaceId);
  if (live.space.liveUrl !== receipt.url || live.version.id !== receipt.versionId) throw stale();
  return live;
}

// Every transition checks both ends of a locally recorded release link.
// A failed write is ambiguous. Read back the live pointer before deciding
// whether a second operation is appropriate.
export async function restoreVersion(run, from, to, check) {
  if (
    from.spaceId !== to.spaceId ||
    from.url !== to.url ||
    from.root !== to.root ||
    from.team !== to.team ||
    from.versionId === to.versionId
  )
    throw stale();
  await remote(run, from);
  try {
    await run([
      'rollback',
      to.versionId,
      '--no-refresh-rewrites',
      '--space',
      to.spaceId,
      '--team',
      to.team,
      '--wait',
      '--wait-timeout',
      '90'
    ]);
  } catch {
    /* Only a verified target can count as restored. */
  }
  await remote(run, to);
  await check();
  await remote(run, to);
}

async function session(work) {
  const root = await mkdtemp(join(tmpdir(), 'peyton-deploy-'));
  try {
    return await work(root);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function checked(app, release, key, signal, probe = probeCloud) {
  const snapshot = await goalSnapshot(app, release.project.id, release.project);
  const { cloud } = release;
  const revision = await probe(cloud.url, cloud.hash, snapshot.files.get('/index.html').body, signal, fetch, key);
  if (!snapshot.current()) throw stale();
  return revision;
}

export async function deployPersistent(
  app,
  project,
  delivery,
  signal,
  { client = spacefastClient, probe = probeCloud, delays = [0, 1500, 5000, 10000] } = {}
) {
  let reason = 'The verified assets, release lineage or owner credentials are unavailable.';
  let receipt;
  try {
    return await session(async root => {
      const { files, current } = await goalSnapshot(app, project.id, project);
      const parent = project.previousProjectId && productionRelease(app, project.previousProjectId);
      const previous = parent?.cloud;
      if (
        !project.goalPersistent ||
        project.workspace !== 'personal' ||
        project.cloudRoot !== (previous?.root ?? project.id) ||
        (parent && (previous.team !== project.cloudTeam || previous.versionId !== project.cloudBaseVersion))
      )
        throw stale();
      const valid = () =>
        !app.closing &&
        !signal.aborted &&
        current() &&
        app.autopilot.status(project.id)?.cloud?.status === 'publishing' &&
        app.autopilot.status(project.id)?.delivery?.hash === delivery.hash &&
        same(app.store.get('projects', project.id), project) &&
        (!parent || same(productionRelease(app, parent.project.id).cloud, previous));
      if (!valid()) throw stale();
      const key = await ownerKey(app.dataDir, project.cloudRoot, !parent);
      const folder = await cloudBundle(files, delivery.hash, root, createHash('sha256').update(key).digest('hex'));
      reason = 'The signed-in account or current live version could not be verified.';
      const run = await client(folder, signal);
      let minimumRevision = 0;
      if (parent) {
        await remote(run, previous);
        minimumRevision = await checked(app, parent, key, signal, probe);
      }
      reason = 'Activation is unconfirmed. Check the existing site before publishing again.';
      const published = await publishVersion(
        run,
        project.cloudTeam,
        async () => {
          if (parent) await remote(run, previous);
          return valid();
        },
        previous
      );
      if (parent && published.space.id !== previous.spaceId) throw stale();
      receipt = {
        spaceId: published.space.id,
        versionId: published.version.id,
        team: project.cloudTeam,
        root: project.cloudRoot,
        hash: delivery.hash,
        url: published.space.liveUrl,
        previousProjectId: parent?.project.id
      };
      try {
        const live = await inspectVersion(run, project.cloudTeam, receipt.spaceId);
        if (live.version.id !== receipt.versionId || (parent && live.space.liveUrl !== previous.url)) throw stale();
        receipt.url = live.space.liveUrl;
        receipt.audience = live.audience.message;
        for (const delay of delays) {
          await wait(delay, undefined, { signal });
          if (!valid()) throw stale();
          try {
            const revision = await probe(receipt.url, delivery.hash, files.get('/index.html').body, signal, fetch, key);
            if (revision < minimumRevision) throw stale();
            await remote(run, receipt);
            if (valid()) return { ...receipt, status: 'live', checkedAt: now() };
          } catch {
            /* Never retry the publish. */
          }
        }
        throw stale();
      } catch {
        reason = 'Live verification failed. The new site may be online.';
        if (parent) {
          reason = 'Live verification and rollback could not be confirmed. Inspect the live channel.';
          // A timeout on the deployment still permits bounded recovery of
          // this exact release, never a different deployment or a database.
          const recovery = AbortSignal.timeout(120000);
          const repair = await client(root, recovery);
          await restoreVersion(repair, receipt, previous, async () => {
            if ((await checked(app, parent, key, recovery, probe)) < minimumRevision) throw stale();
          });
          return {
            ...receipt,
            status: 'rolled-back',
            reason: 'Live checks failed. The previous verified version is back online.',
            checkedAt: now()
          };
        }
        throw stale();
      }
    });
  } catch {
    return { ...receipt, status: 'blocked', reason };
  }
}

export function recordRelease(app, project, cloud, write) {
  app.store.atomic(() => {
    if (project.goalPersistent && project.previousProjectId && cloud.status === 'live') {
      const old = productionRelease(app, project.previousProjectId);
      if (old.cloud.versionId !== project.cloudBaseVersion) throw stale();
      write(old.project.id, { cloud: { ...old.cloud, status: 'superseded', nextProjectId: project.id } });
    }
    write(project.id, { cloud });
  });
}

// Manual rollback or reactivation uses only IDs already bound by Peyton.
// A browser cannot provide a URL, provider team, deploy key or target version.
export async function manageRelease(app, id, body, { client = spacefastClient, probe = probeCloud } = {}) {
  if (body.workspace !== 'personal') throw stale();
  const from = productionRelease(app, id);
  const { cloud } = from;
  if (body.expectedVersion !== cloud.versionId) throw stale();
  const signal = AbortSignal.timeout(180000);
  return session(async root => {
    const run = await client(root, signal);
    await remote(run, cloud);
    const key = await ownerKey(app.dataDir, cloud.root);
    if (body.action === 'open') {
      const url = await loginAddress(cloud, key, signal);
      await promisify(execFile)('/usr/bin/open', [url], { timeout: 10000 });
      return { ok: true };
    }
    const back = body.action === 'rollback';
    if (!back && body.action !== 'restore') throw stale();
    const target = productionRelease(
      app,
      back ? cloud.previousProjectId : cloud.nextProjectId,
      back ? 'superseded' : 'rolled-back'
    );
    if ((back ? target.cloud.nextProjectId : target.cloud.previousProjectId) !== id) throw stale();
    await goalSnapshot(app, target.project.id, target.project);
    const revision = await checked(app, from, key, signal, probe);
    let activated = false;
    try {
      await restoreVersion(run, cloud, target.cloud, async () => {
        activated = true;
        if ((await checked(app, target, key, signal, probe)) < revision) throw stale();
      });
    } catch {
      // Restore the last checked version only if our requested version
      // actually became live and failed its checks.
      if (activated) {
        try {
          await restoreVersion(run, target.cloud, cloud, () => checked(app, from, key, signal, probe));
        } catch {}
      }
      throw fail('Version switch could not be verified. Inspect the live channel.', 409);
    }
    app.store.atomic(() => {
      for (const { row, status } of [
        { row: from, status: back ? 'rolled-back' : 'superseded' },
        { row: target, status: 'live' }
      ]) {
        const saved = app.store.get('local_settings', stateKey(row.project.id));
        if (!same(saved.cloud, row.cloud)) throw stale();
        app.store.put('local_settings', {
          ...saved,
          cloud: { ...row.cloud, status, checkedAt: now() },
          updatedAt: now()
        });
      }
    });
    return { ok: true };
  });
}

export async function loginAddress(cloud, key, signal) {
  if (!validUrl(cloud.url)) throw stale();
  const response = await fetch(new URL('/api/session', cloud.url), {
    method: 'POST',
    headers: { 'X-Workspace': key },
    redirect: 'error',
    signal
  });
  if (response.status !== 200) throw stale();
  const { code } = await response.json();
  if (!/^[a-f0-9]{64}$/.test(code)) throw stale();
  return new URL('/_peyton#' + code, cloud.url).href;
}

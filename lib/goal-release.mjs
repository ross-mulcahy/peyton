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

function verifyContinuity(current, previous) {
  if (current.minimumRevision < previous.minimumRevision || current.minimumRecords < previous.minimumRecords)
    throw stale();
}

function storageFloor(result, cloud, previous = null) {
  const revision = typeof result === 'number' ? result : result?.revision;
  const records = cloud.protocol === 2 ? result?.records : null;
  if (
    !Number.isSafeInteger(revision) ||
    revision < Math.max(cloud.minimumRevision ?? 0, previous?.minimumRevision ?? 0)
  )
    throw stale();
  // Archives retain their slots, so seeing fewer rows after an activation
  // is a storage regression. A legacy worker cannot observe the new tables.
  if (
    cloud.protocol === 2 &&
    (!Number.isSafeInteger(records) || records < Math.max(cloud.minimumRecords ?? 0, previous?.minimumRecords ?? 0))
  )
    throw stale();
  return {
    minimumRevision: revision,
    minimumRecords: records ?? previous?.minimumRecords ?? cloud.minimumRecords ?? 0
  };
}

async function checked(app, release, key, signal, probe = probeCloud) {
  const snapshot = await goalSnapshot(app, release.project.id, release.project);
  const { cloud } = release;
  const result = await probe(
    cloud.url,
    cloud.hash,
    snapshot.files.get('/index.html').body,
    signal,
    fetch,
    key,
    cloud.protocol
  );
  if (!snapshot.current()) throw stale();
  return storageFloor(result, cloud);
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
      let previousStorage = null;
      if (parent) {
        await remote(run, previous);
        previousStorage = await checked(app, parent, key, signal, probe);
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
        protocol: 2,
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
            const result = await probe(
              receipt.url,
              delivery.hash,
              files.get('/index.html').body,
              signal,
              fetch,
              key,
              receipt.protocol
            );
            const storage = storageFloor(result, receipt, previousStorage);
            await remote(run, receipt);
            if (valid()) return { ...receipt, ...storage, status: 'live', checkedAt: now() };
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
            const restored = await checked(app, parent, key, recovery, probe);
            verifyContinuity(restored, previousStorage);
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
export async function manageRelease(
  app,
  id,
  body,
  { client = spacefastClient, probe = probeCloud, request = fetch } = {}
) {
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
    if (['members', 'invite', 'revoke'].includes(body.action)) {
      if (cloud.protocol !== 2 || !same(productionRelease(app, id).cloud, cloud)) throw stale();
      return manageAccess(cloud, key, body, signal, request);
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
    // A broken current application must not strand a known-good release.
    // After repeated failures, an explicit rollback can use the persisted
    // lower bounds. Both version checks and target verification still apply.
    let priorStorage;
    try {
      priorStorage = await checked(app, from, key, signal, probe);
    } catch (error) {
      if (
        !back ||
        cloud.protocol !== 2 ||
        cloud.health?.status !== 'unavailable' ||
        !(cloud.health.failures >= 3) ||
        signal.aborted ||
        !same(productionRelease(app, id).cloud, cloud)
      )
        throw error;
      priorStorage = storageFloor({ revision: cloud.minimumRevision, records: cloud.minimumRecords }, cloud);
    }
    let nextStorage;
    let activated = false;
    try {
      await restoreVersion(run, cloud, target.cloud, async () => {
        activated = true;
        nextStorage = await checked(app, target, key, signal, probe);
        if (target.cloud.protocol !== 2)
          nextStorage.minimumRecords = Math.max(nextStorage.minimumRecords, priorStorage.minimumRecords);
        verifyContinuity(nextStorage, priorStorage);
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
          cloud: {
            ...row.cloud,
            status,
            checkedAt: now(),
            health: undefined,
            ...(status === 'live' ? nextStorage : priorStorage)
          },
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

// These are transient responses to a CSRF-protected local request. Never
// save a member list or a one-use invitation in project history.
async function manageAccess(cloud, key, body, signal, request) {
  const { action, name, role, memberId } = body;
  const change = action === 'invite' ? { action, name, role } : action === 'revoke' ? { action, id: memberId } : null;
  const response = await request(new URL('/api/members', cloud.url), {
    method: change ? 'POST' : 'GET',
    headers: { 'X-Workspace': key, 'Content-Type': 'application/json' },
    body: change ? JSON.stringify(change) : undefined,
    redirect: 'error',
    signal
  });
  if (response.status !== 200) {
    if (response.status === 409)
      throw fail('Access has changed or all slots are in use. Refresh members and revoke unused access.', 409);
    if (response.status === 400) throw fail('Check the member name and role.', 409);
    throw fail('Hosted access could not be verified. Reload the member list before trying again.', 409);
  }
  const input = await response.json();
  function details(raw) {
    const { id, name, role, status, expiresAt } = raw;
    if (
      !cleanId(id) ||
      typeof name !== 'string' ||
      name.length > 64 ||
      !['viewer', 'editor'].includes(role) ||
      !['invited', 'active', 'expired'].includes(status) ||
      !Number.isFinite(Date.parse(expiresAt))
    )
      throw stale();
    return { id, name, role, status, expiresAt };
  }
  if (action === 'members' && Array.isArray(input.members) && input.members.length <= 16 && input.limit === 16)
    return { members: input.members.map(details), limit: 16 };
  if (action === 'revoke' && input.ok === true) return { ok: true };
  if (
    action === 'invite' &&
    typeof input.code === 'string' &&
    /^[a-f0-9]{64}$/.test(input.code) &&
    input.member?.role === role
  )
    return { member: details(input.member), url: new URL('/_peyton#' + input.code, cloud.url).href };
  throw stale();
}

// The live pointer is checked before any authenticated request. A replaced
// site or a network failure must never trigger a blind write or rollback.
export async function inspectRelease(app, release, signal, { client = spacefastClient, probe = probeCloud } = {}) {
  return session(async root => {
    const run = await client(root, signal);
    await remote(run, release.cloud);
    const key = await ownerKey(app.dataDir, release.cloud.root);
    const storage = await checked(app, release, key, signal, probe);
    await remote(run, release.cloud);
    return storage;
  });
}

import { verifyPrivateUpgrade } from './private-upgrade.mjs';
import { displayPreviews } from './display-previews.mjs';
import { privateDatabase } from '../private-site-recovery.mjs';
import { selectRecoveryPoint } from '../private-restore.mjs';
import { privateSaveObserver } from '../private-roadmap.mjs';
import { join } from 'node:path';
import { realpath, mkdir, lstat } from 'node:fs/promises';
import { adoptionFiles, screenPrivateAssets } from '../adoption.mjs';
import { customerTasks, suiteId } from '../customer-outcome.mjs';
import { reviewedChain } from './delivery-evidence.mjs';
import { goalBrowserProfile } from '../goal-browser.mjs';
import { workspacePaths, scanFolder, treeFingerprint } from '../ticket-workspace.mjs';
import { webAssets } from '../preview.mjs';
import { initializeSite, openSite } from '../hosted-app.mjs';
import { servePrivateSite } from '../hosted-server.mjs';
import { recoverPrivateSite } from '../hosted-recovery.mjs';
import { openPrivateBrowser } from './site-browser.mjs';
import { healthFields, inspectPrivateRelease, outcomeWatch } from './site-monitor.mjs';
import { fail, now } from '../store.mjs';

const prefix = 'project-site:';
const stale = () =>
  fail('The project, delivery permission or verified files changed. Check the goal before deploying.', 409);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const browserFile = 'peyton.browser.json';
const unavailable = () =>
  Object.assign(fail('Private site verification unavailable. Check Chrome and project health.', 409), {
    retryDeployment: true
  });
export async function projectJourney(app, project) {
  if (!project.adoption || project.isolation !== 'ticket') throw stale();
  app.workProfile?.checkFolder(project.path);
  const files = await adoptionFiles(project.path, app.dataDir);
  const fixture = files.get(browserFile);
  if (!files.has('web/index.html') || !fixture || fixture.data.length > 65536)
    throw fail('Private deployment needs web/index.html and an existing peyton.browser.json journey.', 409);
  try {
    await goalBrowserProfile(project.path, {
      [browserFile]: { size: fixture.data.length },
      'web/index.html': { size: files.get('web/index.html').data.length }
    });
  } catch {
    throw fail('Provide a desktop and mobile journey with a real interaction and an outcome check.', 409);
  }
  return fixture.sha256;
}

// Reconstruct the receipts from host runs, including the fresh independent
// review. A status field, edited ticket or ordinary CLI build cannot deploy.
async function candidate(app, row, guard) {
  const { store, dataDir } = app;
  guard();
  const project = store.get('projects', row.projectId);
  const { tickets } = reviewedChain(store, project, row);
  const last = tickets.at(-1),
    tree = last.verified.tree;
  if (!row.journey || last.objectiveJourney !== row.journey) throw stale();
  const folder = workspacePaths(dataDir, project.id, last.id, project.path).tree;
  if (last.workCopy.path !== folder || (await realpath(folder)) !== folder) throw stale();
  app.workProfile?.checkFolder(folder);
  const current = () => {
    guard();
    if (!same(project, store.get('projects', project.id)) || tickets.some(t => !same(t, store.get('tickets', t.id))))
      throw stale();
  };
  let journey, journeySource;
  const capture = async () => {
    current();
    if ((await realpath(folder)) !== folder) throw stale();
    const bytes = new Map();
    const inventory = await scanFolder(folder, { goal: true, capture: bytes });
    journey = inventory[browserFile]?.sha256;
    if (
      treeFingerprint(inventory) !== tree ||
      !journey ||
      (!(project.privateApp && row.journey === 'generate') && journey !== row.journey)
    )
      throw stale();
    await screenPrivateAssets(folder, dataDir, inventory, project.privateApp === true);
    journeySource = bytes.get(browserFile).toString('utf8');
    const files = webAssets(inventory, bytes);
    current();
    return files;
  };
  return {
    files: await capture(),
    verify: async () => {
      await capture();
    },
    latest: {
      id: row.id,
      tree,
      runId: row.runId,
      journey,
      journeySource,
      ...(row.product
        ? {
            outcome: row.product.outcome,
            additional: customerTasks(row).slice(1),
            outcomeDigest: suiteId(customerTasks(row))
          }
        : {})
    }
  };
}

export function createProjectSites(app, { inspect = undefined, launch = undefined, listen = servePrivateSite } = {}) {
  const { store, dataDir } = app,
    previews = displayPreviews(store),
    stopping = new AbortController(),
    live = new Map(),
    busy = new Map();
  let closed = false,
    timer;
  const saved = id => store.where('local_settings', 'projectId', id).find(s => s.id === prefix + id);
  function projectFor(record) {
    const p = store.get('projects', record.projectId);
    if (
      closed ||
      app.closing ||
      app.maintenance ||
      !p.adoption ||
      p.workspace !== record.workspace ||
      p.path !== record.path ||
      p.isolation !== 'ticket' ||
      !/^[a-f0-9-]{36}$/.test(p.id)
    )
      throw stale();
    return p;
  }
  function valid(record) {
    try {
      return projectFor(record) && same(record, saved(record.projectId)) && !record.stopped;
    } catch {
      return false;
    }
  }
  async function disconnect(id) {
    const host = live.get(id);
    if (!host) return;
    live.delete(id);
    await host.browser?.close().catch(() => {});
    try {
      await host.listener.close();
    } finally {
      await host.site.close();
    }
  }
  function exclusive(id, fn) {
    if (closed || busy.has(id)) throw fail('The deployment is busy. Try again shortly.', 409);
    const pending = Promise.resolve()
      .then(fn)
      .finally(() => busy.delete(id));
    busy.set(id, pending);
    return pending;
  }
  async function connect(row, create = false) {
    const id = row.projectId,
      old = saved(id);
    if (!old && !create) throw stale();
    const project = store.get('projects', id);
    let record = old ?? {
      id: prefix + id,
      projectId: id,
      workspace: row.workspace,
      path: project.path,
      stopped: false,
      updatedAt: now()
    };
    projectFor(record);
    if (record.stopped || row.workspace !== record.workspace) throw stale();
    const previous = live.get(id);
    if (previous && previous.listener.connected() && !previous.database?.changed() && valid(previous.record))
      return previous;
    const reconnecting = !!previous && !previous.listener.connected();
    await disconnect(id);
    const parent = join(await realpath(dataDir), 'project-sites');
    if (!old) await mkdir(parent, { recursive: true, mode: 0o700 });
    const stat = await lstat(parent);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid() ||
      stat.mode & 0o077 ||
      (await realpath(parent)) !== parent
    )
      throw stale();
    const dir = join(parent, id),
      origin = 'https://' + id + '.invalid';
    if (!old) {
      projectFor(record);
      initializeSite(dir, origin);
      store.put('local_settings', record);
    }
    if (!valid(record)) throw stale();
    const database = projectFor(record).privateApp === true ? privateDatabase(store, dir, record) : undefined;
    const recovery = database?.recover();
    if (recovery) {
      record = store.put('local_settings', {
        ...record,
        databaseRecoveries: [...(record.databaseRecoveries ?? []), recovery],
        status: 'starting',
        outcomeWatch: null,
        nextCheckAt: null,
        updatedAt: now()
      });
    }
    const site = openSite(dir, undefined, database);
    try {
      if (site.origin !== origin) throw stale();
      const observeSave = privateSaveObserver(store, id, site, input => app.notifyUpdate?.(input));
      const listener = await listen({ ...site, observeSave });
      if (!valid(record) || !listener.connected()) {
        await listener.close();
        throw stale();
      }
      const host = {
        site,
        listener,
        observeSave,
        record,
        database,
        browser: null,
        reconnecting: reconnecting || !!recovery
      };
      live.set(id, host);
      return host;
    } catch (error) {
      await site.close();
      throw error;
    }
  }
  async function observe(host) {
    const { site, listener, record } = host;
    if (!valid(record)) throw stale();
    const tracking = JSON.parse(site.pointer().tracking ?? 'null');
    const health = await recoverPrivateSite(site, listener, (release, candidate = null) => {
      // A staged fix and a rollback target each have their own acceptance
      // examples. Legacy deployments only retained the shared journey.
      const previous = tracking?.release !== release.hash ? tracking?.previousChecks : null;
      const checks = candidate ?? previous ?? tracking;
      if ((candidate || previous) && checks.release !== release.hash) throw Error('Private release evidence changed.');
      return (inspect ?? inspectPrivateRelease)(release, checks, stopping.signal);
    });
    if (!valid(record)) throw stale();
    if (!listener.connected()) throw unavailable();
    const pointer = site.pointer();
    const latest = JSON.parse(pointer.tracking ?? 'null');
    const active = pointer.active;
    if (host.browser && (record.active !== active || ['blocked', 'unavailable'].includes(health.status)))
      await host.browser.close();
    const restorePoint = host.database ? site.recoveryPoint() : null;
    const extra = restorePoint?.retained ? restorePoint : restorePoint?.alternate;
    const history = record.restoreHistory ?? [];
    const retained = extra?.retained && !history.some(event => event.retained && event.at === extra.retainedAt);
    host.record = store.put('local_settings', {
      ...record,
      active,
      previous: pointer.previous,
      restorePoint,
      ...(retained && {
        restoreHistory: [
          ...history,
          {
            at: extra.retainedAt,
            snapshotAt: extra.at,
            retained: true,
            release: extra.repair,
            failed: extra.failed
          }
        ]
      }),
      objectiveId: latest?.id,
      release: latest?.release,
      ...healthFields(record, health, host.reconnecting),
      ...(host.database &&
      health.status === 'healthy' &&
      active &&
      health.proved === active &&
      latest?.release === active
        ? { databaseProtection: host.database.checkpoint(active, latest.id) }
        : {}),
      journeyMonitored: !!latest?.journeySource,
      outcomeDigest: latest?.outcomeDigest ?? null,
      outcomeWatch: outcomeWatch(record, latest, health, host.reconnecting),
      rolledBack: !!active && active !== latest?.release
    });
    host.reconnecting = false;
    if (health.status !== record.status && ['rolled_back', 'blocked', 'unavailable'].includes(health.status)) {
      app.notifyUpdate({
        key: record.id + ':' + health.at,
        workspace: record.workspace,
        kind: 'attention',
        title: health.status === 'rolled_back' ? 'Previous release restored' : 'Private deployment needs attention',
        message:
          health.status === 'rolled_back'
            ? 'Two browser checks failed. The previous healthy build is serving the same database.'
            : 'The private site could not be verified. Peyton will check again.'
      });
    }
    if (latest?.release && latest.release === health.failed)
      app.objectives.incident(host.record, latest, health.failureReason);
    else if (health.status === 'blocked' && latest?.release === health.incident)
      app.objectives.incident(host.record, latest, health.reason);
    if (health.status === 'unavailable') await disconnect(record.projectId);
    return health;
  }
  async function deploy(row, guard) {
    // A long-running health check must not turn a verified delivery into
    // a permanent hold. Recheck permission after it releases the site.
    const active = busy.get(row.projectId);
    if (active) await active.catch(() => {});
    if (busy.has(row.projectId)) throw unavailable();
    return exclusive(row.projectId, async () => {
      const { files, latest, verify } = await candidate(app, row, guard);
      const host = await connect(row, true),
        { site } = host;
      const check = async () => {
        await verify();
        if (!valid(host.record)) throw stale();
      };
      const state = site.pointer(),
        tracking = JSON.parse(state.tracking);
      if (tracking?.journey && tracking.journey !== latest.journey) throw stale();
      let result =
        state.active && tracking?.id === row.id && tracking.tree === latest.tree && tracking.release === state.active
          ? state.active
          : null;
      if (!result) {
        if (state.active && (await observe(host)).status === 'unavailable') throw unavailable();
        await check();
        const lastDecision = row.displayDecisions?.at(-1);
        const upgrade = {
          tasks: customerTasks(row),
          ...(row.examplesApprovedAt && !row.repairOf && !row.ownership?.parent
            ? {
                brief: row.brief,
                scope: [row.workspace, row.projectId, row.id, row.proposal, latest.tree, latest.outcomeDigest],
                approved: lastDecision?.approvedAt ? lastDecision.proposal : undefined,
                preview: (proposal, comparison) => previews.remember(row.id, proposal, comparison)
              }
            : {})
        };
        const publish = () =>
          site.publish(files, site.pointer(), latest, check, input =>
            verifyPrivateUpgrade(input, stopping.signal, undefined, upgrade)
          );
        result = await publish();
        if (result?.staged) {
          if ((await observe(host)).status === 'unavailable') throw unavailable();
          result = await publish();
        }
      }
      if (result?.waiting) throw unavailable();
      if (typeof result !== 'string') throw fail('The candidate did not pass its release check.', 409);
      if (host.browser && host.record.active !== result) await host.browser.close();
      let health = await observe(host);
      if (health.status === 'suspect' || health.confirmations === 1) health = await observe(host);
      if (health.status === 'unavailable') throw unavailable();
      if (health.status !== 'healthy' || health.proved !== result)
        throw fail('The deployment did not pass its live check. Review site health.', 409);
      return result;
    });
  }
  let monitoring = false;
  async function monitor() {
    if (monitoring) return;
    monitoring = true;
    try {
      await sweep();
    } finally {
      monitoring = false;
    }
  }
  async function sweep() {
    if (closed || app.closing || app.maintenance) return;
    for (const [id, host] of live) if (!busy.has(id) && !valid(host.record)) await exclusive(id, () => disconnect(id));
    const rows = store
      .all('local_settings')
      .filter(s => s.id.startsWith(prefix) && !s.stopped && !busy.has(s.projectId));
    const due = rows
      .filter(
        s =>
          valid(s) &&
          (!s.checkedAt ||
            (s.status !== 'unavailable' &&
              (!live.get(s.projectId)?.listener.connected() || live.get(s.projectId)?.database?.changed())) ||
            !(Date.parse(s.nextCheckAt) > Date.now()) ||
            Date.parse(s.checkedAt) > Date.now())
      )
      .sort((a, b) => (Date.parse(a.checkedAt) || 0) - (Date.parse(b.checkedAt) || 0));
    // Drain every due site without making a slow browser hold the fleet.
    async function worker() {
      while (due.length && !closed && !app.maintenance && !app.closing) {
        const row = due.shift();
        if (!valid(row) || busy.has(row.projectId)) continue;
        await exclusive(row.projectId, async () => {
          try {
            return await observe(await connect(row));
          } catch {
            if (valid(row)) {
              store.put('local_settings', {
                ...row,
                outcomeWatch: row.outcomeWatch ? { ...row.outcomeWatch, streak: 0 } : null,
                ...healthFields(row, { status: 'unavailable', at: now(), reason: 'probe' })
              });
              if (row.status !== 'unavailable')
                app.notifyUpdate({
                  key: row.id + ':unavailable:' + row.updatedAt,
                  workspace: row.workspace,
                  kind: 'attention',
                  title: 'Private app unavailable',
                  message: 'Peyton will retry the existing site without replacing its database.'
                });
            }
          }
        });
      }
    }
    await Promise.all([worker(), worker()]);
  }
  // Wait for this app only. Re-read the binding after a pending operation,
  // since it might have stopped the app or switched to a different release.
  async function refreshFeedback(expected) {
    const id = expected.projectId;
    const failure = () => fail('Peyton could not confirm this version is working. Your feedback was not applied.', 409);
    function current() {
      const row = saved(id);
      if (
        !row ||
        !valid(row) ||
        row.rolledBack ||
        row.status !== 'healthy' ||
        row.workspace !== expected.workspace ||
        row.path !== expected.path ||
        row.objectiveId !== expected.objectiveId ||
        row.active !== expected.active
      )
        throw failure();
      return row;
    }
    const fresh = () => Date.parse(current().nextCheckAt) > Date.now();
    try {
      const pending = busy.get(id);
      if (pending) await pending;
      if (fresh()) return;
      await exclusive(id, async () => {
        if (!fresh()) await observe(await connect(current()));
      });
      if (!fresh()) throw failure();
    } catch {
      throw failure();
    }
  }
  async function control(id, body) {
    return exclusive(id, async () => {
      const record = saved(id);
      if (!record || projectFor(record).workspace !== body.workspace || body.updatedAt !== record.updatedAt)
        throw stale();
      if (body.action === 'restore' || body.action === 'dismissRecovery') {
        const dismiss = body.action === 'dismissRecovery';
        const point = selectRecoveryPoint(record.restorePoint, body.restoreId);
        if (
          record.stopped ||
          !projectFor(record).privateApp ||
          (dismiss && (!point.retained || body.confirmDismiss !== 'yes')) ||
          point.replacement !== (point.dataOnly ? record.previous : record.active) ||
          point.release !== (point.dataOnly ? record.active : record.previous)
        )
          throw stale();
        const host = await connect(record);
        if (!dismiss) await host.browser?.close();
        if (!valid(record) || !same(host.site.recoveryPoint(), record.restorePoint)) throw stale();
        if (dismiss) {
          const event = host.site.dismissRecoveryPoint(point.id);
          host.record = store.put('local_settings', {
            ...record,
            restorePoint: host.site.recoveryPoint(),
            restoreHistory: [...(record.restoreHistory ?? []), event],
            updatedAt: now()
          });
          return { dismissed: true };
        }
        const event = host.site.restorePrivate(point.id);
        host.record = store.put('local_settings', {
          ...record,
          status: 'starting',
          active: event.release,
          previous: event.dataOnly ? record.previous : event.from,
          restorePoint: null,
          restoreHistory: [...(record.restoreHistory ?? []), event],
          outcomeWatch: null,
          nextCheckAt: null,
          updatedAt: now()
        });
        let health = await observe(host);
        if (health.confirmations === 1) health = await observe(host);
        return { restored: event.release, status: health.status };
      }
      if (body.action === 'stop') {
        store.put('local_settings', {
          ...record,
          stopped: true,
          status: 'offline',
          nextCheckAt: null,
          updatedAt: now()
        });
        await disconnect(id);
        return { stopped: true };
      }
      if (body.action === 'start' || body.action === 'check') {
        if (record.stopped && body.action !== 'start') throw stale();
        if (record.stopped)
          store.put('local_settings', {
            ...record,
            stopped: false,
            status: 'starting',
            nextCheckAt: null,
            updatedAt: now()
          });
        const { status, active, reason, at, proved } = await observe(await connect(record));
        return { status, active, reason, at, proved };
      }
      if (body.action !== 'open' || record.stopped) throw stale();
      const host = await connect(record);
      if (host.reconnecting) await observe(host);
      const current = () =>
        valid(host.record) &&
        host.listener.connected() &&
        host.site.pointer().active === record.active &&
        host.record.status === 'healthy';
      if (!current()) throw stale();
      await host.browser?.close();
      host.browser = await openPrivateBrowser(host.site, host.listener, current, launch, host.observeSave);
      return { opened: true };
    });
  }
  function start() {
    const tick = () => monitor().catch(() => app.diagnostics?.log('project_site.monitor_failed', {}));
    timer = setInterval(tick, 15000).unref();
    void tick();
  }
  return {
    start,
    deploy,
    refreshFeedback,
    control,
    monitor,
    async close() {
      closed = true;
      stopping.abort();
      clearInterval(timer);
      await Promise.allSettled([...busy.values()]);
      previews.close();
      await Promise.all([...live.keys()].map(disconnect));
    }
  };
}

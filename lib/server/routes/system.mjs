import { guestSites } from '../../guest-sites.mjs';
import { guestRoot } from '../../guest.mjs';
import { realpath } from 'node:fs/promises';
import { learningLedger } from '../../learning-ledger.mjs';
import { usageReport } from '../../ai-usage.mjs';
import { fail, now } from '../../store.mjs';
import { browserSetup, previewTestProfile } from '../../verification.mjs';
import { NEXT } from './next.mjs';

// Keep active work and errors immediately available. Historical success
// logs are fetched on expansion. Accounting and export use the full snapshot.
function board(snapshot) {
  const { runs } = snapshot;
  if (runs.length <= 100) return snapshot;
  return {
    ...snapshot,
    runs: runs.map((run, i) => {
      if (i >= runs.length - 100 || run.status !== 'succeeded' || !run.events?.length) return run;
      return { ...run, events: [], deferredEvents: run.events.length };
    })
  };
}

// Usage, benchmarks, diagnostics, build and state routes. The maintenance guard sits here: every write after it, in this group and later groups, waits until no backup or restore is active. Only reads, diagnostics and benchmark cancellation come before it.
// Returns NEXT when no route in this group matches.
export function createSystemRoutes(app) {
  const {
    store,
    models,
    benchmarks,
    diagnostics,
    buildInfo,
    dataDir,
    hasActive,
    snapshot,
    connections,
    backups,
    csrf
  } = app;
  return async function systemRoutes(method, path, body) {
    const usageMatch = path.match(/^\/api\/usage\/(work|personal)(?:\/([^/]+))?$/);
    if (method === 'GET' && usageMatch) {
      if (usageMatch[2] && store.get('projects', usageMatch[2]).workspace !== usageMatch[1])
        throw fail('Project belongs to another Space.', 403);
      return usageReport({
        runs: store.all('runs', { includeDeleted: true }),
        tickets: store.all('tickets', { includeDeleted: true }),
        workspace: usageMatch[1],
        projectId: usageMatch[2]
      });
    }
    const learningMatch = path.match(/^\/api\/learning\/(work|personal)(?:\/([^/]+))?$/);
    if (method === 'GET' && learningMatch) {
      if (learningMatch[2] && store.get('projects', learningMatch[2]).workspace !== learningMatch[1])
        throw fail('Project belongs to another Space.', 403);
      return {
        ...learningLedger({
          runs: store.all('runs', { includeDeleted: true }),
          tickets: store.all('tickets', { includeDeleted: true }),
          workspace: learningMatch[1],
          projectId: learningMatch[2]
        }),
        releaseComparison: app.outcomeTracking.read(learningMatch[1], learningMatch[2])
      };
    }
    if (method === 'GET' && path === '/api/benchmarks/options') {
      let catalog = [];
      try {
        catalog = await models();
      } catch {}
      return { models: catalog };
    }
    const benchmarkCancel = path.match(/^\/api\/benchmarks\/(benchmark:[a-f0-9-]+)\/cancel$/);
    if (method === 'POST' && benchmarkCancel) return benchmarks.cancel(benchmarkCancel[1]);
    if (method === 'GET' && path === '/api/diagnostics') return diagnostics.status();
    if (method === 'GET' && path === '/api/diagnostics/download') return diagnostics.download();
    // Only the operation holding the lock may be interrupted. A backup
    // or restore never exposes an exception for arbitrary project writes.
    const owner = app.missionCheck?.projectId ?? app.repairProject;
    const stoppingRepair =
      owner && method === 'POST' && body?.action === 'stop' && path === '/api/projects/' + owner + '/autopilot';
    if (
      method === 'POST' &&
      app.projectRecovery &&
      path === '/api/projects/' + app.projectRecovery.projectId + '/recovery/stop'
    ) {
      app.projectRecovery.controller.abort();
      return { stopped: true };
    }
    if (app.maintenance && method !== 'GET' && !stoppingRepair)
      throw fail('A workspace backup or restore is in progress. Try again shortly.', 409);
    if (method === 'POST' && path === '/api/benchmarks/quote') return benchmarks.quote(body);
    if (method === 'POST' && path === '/api/benchmarks') return benchmarks.start(body);
    if (method === 'GET' && path === '/api/verification/browser-setup') {
      if (app.maintenance) throw fail('A workspace backup or restore is in progress. Try again shortly.', 409);
      return browserSetup();
    }
    const testPreview = path.match(/^\/api\/projects\/([^/]+)\/test-profile\/preview$/);
    if (method === 'POST' && testPreview) return previewTestProfile(store.get('projects', testPreview[1]));
    if (method === 'GET' && path === '/api/build') return buildInfo;
    if (method === 'POST' && path === '/api/diagnostics/settings') {
      if (typeof body.enabled !== 'boolean') throw fail('Choose whether diagnostic logging is on.');
      // Turn logging off before saving, so the change itself is not recorded.
      if (!body.enabled) diagnostics.setEnabled(false);
      store.put('local_settings', { id: 'diagnostics', enabled: body.enabled });
      diagnostics.setEnabled(body.enabled);
      return diagnostics.status();
    }
    if (method === 'GET' && (path === '/api/desktop/status' || (app.workProfile && path === '/api/work/status'))) {
      const updates = store.all('notifications').filter(item => !item.readAt);
      return {
        app: 'peyton',
        dataDirectory: await realpath(dataDir),
        pid: process.pid,
        buildInfo,
        active: hasActive(),
        maintenance: app.maintenance,
        unreadCount: updates.length,
        latestUpdateId: updates.at(-1)?.id ?? null
      };
    }
    const activity = path.match(/^\/api\/runs\/([^/]+)\/activity$/);
    if (method === 'GET' && activity) {
      const run = store.get('runs', activity[1]);
      if (app.workProfile && store.get('projects', run.projectId).workspace !== 'work')
        throw fail('Project belongs to another Space.', 403);
      return { events: run.events };
    }
    if (method === 'GET' && path === '/api/state')
      return {
        buildInfo,
        ...board(snapshot()),
        goalCare: app.goalCare.snapshot(),
        goalPortfolio: app.goalCare.portfolio(),
        ...(dataDir === guestRoot + '/data' ? { guestSites: guestSites(store) } : {}),
        connections: await connections(),
        backups: await backups.list(),
        csrf,
        active: hasActive(),
        maintenance: app.maintenance,
        icloud: app.cloud.status()
      };
    if (method === 'GET' && path === '/api/export')
      return {
        version: 1,
        exportedAt: now(),
        ...snapshot(),
        goalCare: app.goalCare.snapshot(),
        ...Object.fromEntries(
          ['projects', 'tickets', 'runs', 'captures', 'trash', 'queue', 'notifications'].map(table => [
            table,
            store.all(table, { includeDeleted: true })
          ])
        )
      };
    return NEXT;
  };
}

import { createObjectives } from './lib/server/objectives.mjs';
import { createProjectSites } from './lib/server/project-sites.mjs';
import { createGoalCare } from './lib/goal-care.mjs';
import { recoveryReports } from './lib/guest-sites.mjs';
import { createPreview } from './lib/preview.mjs';
import { createGoalHealth } from './lib/goal-health.mjs';
import { createGoalDeployments } from './lib/goal-deployment.mjs';
import { allowGoalOverlap } from './lib/goal-schedule.mjs';
import { createRoutines } from './lib/routines.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBuildInfo } from './lib/build-info.mjs';
import { createDiagnostics } from './lib/diagnostics.mjs';
import { createQueue } from './lib/queue.mjs';
import { createAutopilot } from './lib/autopilot.mjs';
import { createStore } from './lib/store.mjs';
import { runAnthropic } from './lib/anthropic.mjs';
import { codexStatus, runCodex, runDeepSeek, runOpenRouter, listCodexModels } from './lib/workers.mjs';
import { acquireServerLock } from './lib/server/lock.mjs';
import { instrumentStore } from './lib/server/store-diagnostics.mjs';
import { createChangeFeed } from './lib/server/changes.mjs';
import { createServices } from './lib/server/services.mjs';
import { createRunner } from './lib/server/runs.mjs';
import { createSourceControl } from './lib/source-control.mjs';
import { createAppChecks } from './lib/server/app-checks.mjs';
import { createDecisionPump } from './lib/server/decision-pump.mjs';
import { createGuidance } from './lib/server/guidance.mjs';
import { createChat } from './lib/server/chat.mjs';
import { createApi } from './lib/server/api.mjs';
import { createHttpServer } from './lib/server/http.mjs';
import { activateWorkProfile, workData, workMarker } from './lib/server/work-profile.mjs';

const root = dirname(fileURLToPath(import.meta.url));
let loadedEnv = false;

// Wires the app together. Each piece lives in lib/server/:
//   services.mjs        shared services and helpers, plus the mutable app state
//   runs.mjs            quoting, starting and finishing worker and verification runs
//   decision-pump.mjs   background decision reviews and app-owned recovery
//   api.mjs + routes/   the JSON API, split into ordered route groups
//   http.mjs            the HTTP server, static files and request checks
export function createApp(
  {
    dataDir = join(root, 'data'),
    workRoot,
    workers = { codex: runCodex, deepseek: runDeepSeek, openrouter: runOpenRouter, anthropic: runAnthropic },
    checkCodex = codexStatus,
    getModels = listCodexModels,
    connectionOptions,
    cloudOptions,
    verificationOptions = {},
    goalRoot = undefined,
    siteRoot = undefined,
    recoveryGrants = [],
    benchmarkOptions = {},
    context7Options = {},
    priceOptions = {},
    appConnectorOptions = {},
    ownerFileOptions = {}
  } = /**
   * @type {{
   *   dataDir?: string,
   *   workRoot?: string,
   *   workers?: Record<string, (...args: any[]) => Promise<any>>,
   *   checkCodex?: () => Promise<{ available: boolean, message?: string }>,
   *   getModels?: () => Promise<any>,
   *   connectionOptions?: object,
   *   cloudOptions?: object,
   *   verificationOptions?: object,
   *   goalRoot?: string,
   *   siteRoot?: string,
   *   recoveryGrants?: object[],
   *   benchmarkOptions?: object,
   *   context7Options?: object,
   *   priceOptions?: { fetchImpl?: typeof fetch | null },
   *   appConnectorOptions?: Parameters<typeof createAppChecks>[1],
   *   ownerFileOptions?: { home?: string }
   * }}
   */ ({})
) {
  if (workRoot !== undefined) dataDir = workData(workRoot);
  else {
    if (existsSync(join(dataDir, workMarker))) throw Error('Start this workspace with scripts/work-instance.mjs.');
    if (!loadedEnv && existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
    loadedEnv = true;
  }
  const buildInfo = readBuildInfo(root);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = acquireServerLock(dataDir);
  let store, workProfile;
  try {
    store = createStore(dataDir);
    if (workRoot !== undefined) {
      workProfile = activateWorkProfile(workRoot, store);
      const anthropic = workers.anthropic;
      workers = {
        anthropic: request => {
          if (request.run?.allowEdits) workProfile.checkFolder(request.directory);
          return anthropic(request);
        }
      };
      checkCodex = async () => ({ available: false, message: 'Disabled in this Work instance.' });
      getModels = async () => [];
      connectionOptions = { ...connectionOptions, env: {} };
      verificationOptions = { commandImpl: workProfile.commandImpl };
      priceOptions = { fetchImpl: null };
      cloudOptions = { driveRoot: join(dataDir, 'disabled') };
    }
  } catch (error) {
    store?.close();
    unlinkSync(lockPath);
    throw error;
  }
  const diagnostics = createDiagnostics(dataDir),
    requestContext = new AsyncLocalStorage();
  try {
    diagnostics.setEnabled(store.get('local_settings', 'diagnostics').enabled !== false);
  } catch {
    /* On by default. */
  }
  instrumentStore(store, diagnostics, requestContext);
  diagnostics.log('service.started', { build: buildInfo.build });
  const app = createServices({
    root,
    dataDir,
    workers,
    checkCodex,
    getModels,
    connectionOptions,
    cloudOptions,
    verificationOptions: { ...verificationOptions, buildStore: store },
    benchmarkOptions,
    context7Options,
    priceOptions,
    buildInfo,
    store,
    diagnostics,
    requestContext
  });
  // One-click owner file grants never reach Peyton's own source or data.
  Object.assign(app, { recoveryGrants, goalRoot });
  app.ownerFileOptions = { ...ownerFileOptions, protectedFolders: [root, dataDir] };
  const { active, backups, hasActive, notifyUpdate } = app;
  if (workProfile) {
    Object.assign(app, { workProfile });
    const projectPath = app.projectPath;
    app.projectPath = async input => {
      const path = await projectPath(input);
      workProfile.checkFolder(path);
      return path;
    };
  } else Object.assign(app, { sourceControl: createSourceControl(app) });
  Object.assign(app, createRunner(app));
  Object.assign(app, createGuidance(app));
  Object.assign(app, createChat(app));
  Object.assign(app, createAppChecks(app, appConnectorOptions));
  Object.assign(app, createDecisionPump(app));
  const { quoteRun, startRun, kickDecisionReviews } = app;
  // The decision pump runs when the workspace changes, and at least once a
  // second for reviews that become due with time.
  app.changes = createChangeFeed(store, {
    onChange: () => {
      if (!app.maintenance && !app.closing) app.outcomeTracking.sync();
      kickDecisionReviews();
      app.autopilot?.kick();
      app.objectives?.kick();
    }
  });

  app.queue = createQueue({
    store,
    startRun,
    canRun: job =>
      !app.reviewPumping &&
      !app.maintenance &&
      !app.writesInFlight &&
      (!hasActive() || (!app.startingRun && allowGoalOverlap(app, job?.ticketId, job?.id))),
    dispatchReady: projectId => !app.autopilot?.restartingGoal(projectId),
    quote: quoteRun,
    cancelRun: runId => active.get(runId)?.abort('Cancelled by you'),
    notify: notifyUpdate
  });
  app.queue.reconcileCompleted();
  app.autopilot = createAutopilot({ app, store, queue: app.queue, notify: notifyUpdate });
  for (const run of store.all('runs').filter(run => run.status === 'interrupted')) {
    const project = store.get('projects', run.projectId);
    notifyUpdate({
      key: `run:${run.id}:finished`,
      workspace: project.workspace,
      ticketId: run.ticketId,
      runId: run.id,
      kind: 'attention',
      title: 'Work was interrupted',
      message: run.error
    });
  }

  app.objectives = createObjectives(app);
  app.projectSites = createProjectSites(app);
  app.preview = createPreview(app);
  app.deployments = createGoalDeployments(app);
  const hostedHealth = createGoalHealth(app);
  app.goalCare = createGoalCare(app, siteRoot ? { readSites: () => recoveryReports(siteRoot) } : {});
  app.routines = createRoutines(app);
  const server = (app.server = createHttpServer(app, createApi(app)));
  server.once('listening', () => {
    if (!workProfile) {
      app.deployments.start();
      hostedHealth.start();
      app.goalCare.start();
      app.routines.schedule();
      app.cloud.start();
      app.sourceControl.start();
    }
    app.autopilot.kick();
    app.objectives.kick();
    app.projectSites.start();
    kickDecisionReviews();
  });
  async function close() {
    app.closing = true;
    await app.objectives.close();
    await app.projectSites.close();
    app.projectRecovery?.controller.abort();
    app.routines.close();
    await app.goalCare.close();
    await hostedHealth.close();
    await app.deployments.close();
    await app.preview.close();
    app.appChecks.manager.close();
    app.changes.close();
    app.queue.close();
    await app.autopilot.close();
    for (const controller of active.values()) controller.abort('Peyton is shutting down');
    await new Promise(resolve => server.close(resolve));
    const deadline = Date.now() + 5000;
    while ((active.size || app.startingRun) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 50));
    await app.sourceControl?.close();
    await app.cloud.close();
    if (!active.size && !app.startingRun) store.close();
    backups.close();
    diagnostics.log('service.stopped', { build: buildInfo.build });
    await diagnostics.close();
    try {
      unlinkSync(lockPath);
    } catch {
      /* Already removed. */
    }
  }
  return { server, store, cloud: app.cloud, changes: app.changes, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let app;
  try {
    const recoveryGrants =
      process.argv[2] === '--recovery-grant'
        ? await (await import('./lib/recovery-host.mjs')).localVerifiers(process.argv[3], process.argv[4])
        : [];
    if (process.argv[2] === '--guest') {
      if (process.platform !== 'linux' || process.getuid() === 0)
        throw Error('The Debian guest needs its own non-root service account.');
      process.umask(0o077);
      const { guestWorkspace, guestRoot } = await import('./lib/guest.mjs');
      app = createApp(guestWorkspace(guestRoot));
    } else app = createApp({ recoveryGrants });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 4310);
  app.server.listen(port, '127.0.0.1', () =>
    console.log(`Peyton is ready at http://127.0.0.1:${app.server.address().port}`)
  );
  app.server.on('error', async error => {
    console.error(
      error.code === 'EADDRINUSE'
        ? `Port ${port} is already in use. Set PORT in .env to use another port.`
        : error.message
    );
    await app.close();
    process.exitCode = 1;
  });
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      await app.close();
    });
}

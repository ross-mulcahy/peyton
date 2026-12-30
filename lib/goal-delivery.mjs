import { checkRecordFields } from './hosted-fields.mjs';
import { fleetCapacity, reviewedImport } from './goal-fleet.mjs';
import { journeyRegression } from './goal-browser.mjs';
import { managedFamily, familyRequest } from './goal-membership.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdir, mkdtemp, realpath, rm, rename } from 'node:fs/promises';
import { choice, fail, id, now, text } from './store.mjs';
import { reviewSettings } from './code-review.mjs';
import { capabilities } from './providers.mjs';
import { folderGrant } from './folder-access.mjs';
import { runTokens, missionBudgetAllows } from './mission-budget.mjs';
import { observedChecks } from './review-proof.mjs';
import {
  scanFolder,
  workspacePaths,
  treeFingerprint,
  copyTrackedSnapshot as copySnapshot
} from './ticket-workspace.mjs';
import { goalTestProfile, runVerification, passingChecks } from './verification.mjs';
import { ticketView } from './ticket-folder.mjs';
import { verifiedForDependents, verificationStamp } from './autonomy.mjs';
import { goalRoadmap } from './goal-roadmap.mjs';
import { goalBaseTree } from './goal-join.mjs';
import { canShareCoordinator, goalTestFloor, matchesGoalTicket } from './goal-schedule.mjs';
import { deployPersistent, productionRelease, recordRelease } from './goal-release.mjs';
import { publishCloud, cloudTarget } from './goal-cloud.mjs';
import { goalProduct, goalDraft, goalDependencies } from './goal-plan.mjs';
import { requirePrivateAccess } from './private-access.mjs';
import { structureGoal, identifyChanges, checkExecutionPlan, roadmapRequest } from './goal-structure.mjs';
import { architectureRequest, checkArchitecture } from './goal-architecture.mjs';
import { portfolioBusy, portfolioRequest } from './goal-portfolio.mjs';

// This key is local to the host. A normal scope request cannot opt itself into dispatch.
export const goalRequest = Symbol('goalRequest');
const inventory = async (folder, capture = undefined) => {
  if ((await realpath(folder)) !== folder) throw fail('Build folder changed.', 409);
  return scanFolder(folder, { goal: true, capture });
};
const fingerprint = treeFingerprint;

async function architectureEvidence(project, source, expected) {
  const inherited = await inventory(project.projectFolder ?? project.path);
  const bytes = new Map();
  const files = await inventory(source, bytes);
  if (fingerprint(inherited) !== project.initialTree || fingerprint(files) !== expected)
    throw fail('Source changed during architectural verification.', 409);
  return checkArchitecture(project.goalArchitecture, inherited, files, bytes);
}

async function featureJourney(project, stage) {
  const parent = project.projectFolder ?? project.path;
  const inherited = await inventory(parent);
  if (fingerprint(inherited) !== project.initialTree) throw fail('Original journey source changed.', 409);
  return journeyRegression(parent, inherited, stage, await inventory(stage));
}

export function goalBudgetKnown(mission, history) {
  return !history.some(
    run =>
      run.missionId === mission.runId &&
      run.status !== 'running' &&
      run.type !== 'verification' &&
      (!runTokens(run) || (run.parallel && !run.parallel.complete))
  );
}

// Check what can actually ship on each ticket. An undeclared dependency on
// ignored or temporary files must fail while repair attempts are still available.
export async function verifyGoalTicket(store, ticket, options) {
  const { project, baselineRun, signal } = options;
  const source = project.path;
  const expected = baselineRun?.goalChange?.after;
  if (
    !project.goalProject ||
    !expected ||
    baselineRun.ticketId !== ticket.id ||
    source !== ticket.workCopy?.path ||
    source !== workspacePaths(options.dataDir, project.id, ticket.id, project.projectFolder).tree
  )
    throw fail('Cannot verify a goal without its current ticket snapshot.', 409);
  const structural = ticket.goalFinal && project.goalArchitecture;
  const minimumGoalTests = Math.max(goalTestFloor(store, project, ticket), structural ? project.inheritedTests + 1 : 0);
  const unresolved = [];
  const initial = await goalBaseTree(store, project, ticket, unresolved);
  let goalScopeError = '';
  if (ticket.concurrent) {
    const current = await inventory(source);
    const paths = ticket.concurrent.paths;
    const inherited = Object.fromEntries(Object.entries(current).filter(([path]) => !paths.includes(path)));
    if (paths.some(path => !current[path]?.size) || fingerprint(inherited) !== initial)
      goalScopeError =
        'Restore all inherited files, remove extra files and supply exactly these new files for this independent ticket: ' +
        paths.join(', ');
  }
  if (structural) goalScopeError = (await architectureEvidence(project, source, expected)).error ?? '';
  signal.throwIfAborted();
  const stage = await mkdtemp(join(dirname(project.projectFolder), '.check-ticket-'));
  try {
    await copySnapshot(source, stage, expected);
    if (ticket.goalFinal && project.goalRoadmapFeature) goalScopeError = await featureJourney(project, stage);
    if (ticket.goalFinal && project.goalSelfHosted)
      goalScopeError ||= await checkRecordFields(project, stage, expected);
    signal.throwIfAborted();
    const evidence = await runVerification({
      ...options,
      project: { ...project, path: stage },
      minimumGoalTests,
      unresolved,
      goalScopeError
    });
    if (
      evidence.report.passed &&
      (evidence.report.tree !== expected || fingerprint(await inventory(source)) !== expected)
    )
      throw fail('The goal changed during clean verification.', 409);
    return evidence;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function checkReady(app, workspace, root = null, importing = false) {
  if (
    app.closing ||
    app.maintenance ||
    app.queue.preferences().paused ||
    (root
      ? portfolioBusy(app, root, importing)
      : app.hasActive() ||
        app.store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running'))
  )
    throw fail('Goal builds need idle, unpaused dispatch.', 409);
  const provider = goalProvider(app, workspace);
  if (!provider)
    throw fail('Goal builds need an enabled subscription coding worker and independent subscription review.', 409);
  return provider;
}
export function goalProvider(app, workspace) {
  const reviewer = reviewSettings(app.store, workspace);
  const provider = app
    .allowedProviders(workspace)
    .find(p => capabilities(p).localFiles && capabilities(p).billing === 'subscription' && capabilities(p).commandLog);
  return provider && reviewer.enabled && ['auto', provider].includes(reviewer.provider) ? provider : null;
}

export async function priorBuild(app, projectId, workspace, capture = undefined) {
  const project = app.store.get('projects', projectId);
  const prior = app.autopilot.status(project.id)?.delivery;
  if (
    project.deletedAt ||
    project.workspace !== workspace ||
    !prior?.path ||
    prior.path !== join(app.goalRoot ?? join(homedir(), 'Peyton Builds'), project.id, 'Build') ||
    project.goalProject !== true
  )
    throw fail('Choose a delivered build from this Space.', 409);
  const files = await inventory(prior.path, capture);
  if (fingerprint(files) !== prior.hash)
    throw fail('The delivered build has changed. Its evidence cannot be reused.', 409);
  return { project, files, path: prior.path, tests: prior.tests.count };
}
export async function revealGoal(app, id, workspace) {
  const { path } = await priorBuild(app, id, workspace);
  await promisify(execFile)('/usr/bin/open', ['-R', join(path, 'README.md')], { timeout: 10000 });
  return { ok: true };
}
export async function startGoal(app, input, beforeCommit = undefined) {
  const workspace = choice(input.workspace, ['personal', 'work'], 'Space');
  const projectId = id();
  const family = beforeCommit
    ? input[familyRequest]
    : workspace === 'personal' && input.product === 'self-hosted' && input.care === true && !input.previousProjectId
      ? projectId
      : null;
  const provider = checkReady(app, workspace, family);
  if (beforeCommit) {
    const worker = app.providers.get(provider);
    if (worker.readiness && !(await worker.readiness()).available) throw fail('Waiting for subscription sign-in.', 409);
  }
  const goal = text(input.goal, 'Goal', 8000, true);
  const maxTokens = input.maxTokens ?? 30000000,
    maxMinutes = input.maxMinutes ?? 720;
  if (
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1000 ||
    maxTokens > 90000000 ||
    !Number.isInteger(maxMinutes) ||
    maxMinutes < 1 ||
    maxMinutes > 1440
  )
    throw fail('Use 1–1,440 minutes and 1,000–90,000,000 tokens.');
  const name = text(input.name ?? '', 'Build name', 100) || goal.replace(/\s+/g, ' ').slice(0, 70);
  const prior = input.previousProjectId ? await priorBuild(app, input.previousProjectId, workspace) : null;
  if (prior?.project.goalHandedOff) throw fail('This project has moved. Continue on its new coordinator.', 409);
  const selfHosted = prior?.project.goalSelfHosted === true || input.product === 'self-hosted';
  if (
    selfHosted &&
    (workspace !== 'personal' ||
      input.cloudTeam ||
      (prior && !prior.project.goalSelfHosted) ||
      (input.product !== undefined && input.product !== 'self-hosted'))
  )
    throw fail('Use a Personal self-hosted web goal and keep its original delivery target.');
  if (input.care !== undefined && (typeof input.care !== 'boolean' || !selfHosted || prior))
    throw fail('Only a new self-hosted goal can set ongoing care.');
  if (input.roadmap !== undefined && (typeof input.roadmap !== 'boolean' || (input.roadmap && !input.care)))
    throw fail('Roadmap planning requires ongoing care on a new Personal self-hosted goal.');
  if (
    input.continuous !== undefined &&
    (typeof input.continuous !== 'boolean' || (input.continuous && input.roadmap !== true))
  )
    throw fail('Automatic renewal requires a feature roadmap.');
  const cloud = cloudTarget(input, workspace, prior);
  const persistent = input.product === 'persistent';
  const baseRelease = persistent && prior ? productionRelease(app, prior.project.id).cloud : null;
  const product = goalProduct(goal, cloud || selfHosted ? 'web' : input.product, prior?.project);
  // A phone or shared dashboard may be phrased without the words "web app".
  // Check automatic selection too, before allocating a folder or calling a planner.
  const automatic = !prior && (input.product ?? 'auto') === 'auto';
  if (!cloud && !selfHosted && (product.goalWeb || automatic)) requirePrivateAccess(goal, input.audience, input.device);
  const base = app.goalRoot ?? join(homedir(), 'Peyton Builds');
  await mkdir(base, { recursive: true, mode: 0o700 });
  if ((await realpath(base)) !== base) throw fail('The build root must be a regular folder.', 409);
  const root = join(base, projectId),
    folder = join(root, 'Source');
  await mkdir(root, { mode: 0o700 });
  await mkdir(folder, { mode: 0o700 });
  const path = await app.projectPath(folder);
  const previous = prior?.project;
  if (prior) await copySnapshot(prior.path, folder, prior.files);
  const createdAt = now();
  const goalWorkerCap = beforeCommit ? input[portfolioRequest] : fleetCapacity(app).workers;
  const project = {
    id: projectId,
    workspace,
    name,
    path,
    createdAt,
    updatedAt: createdAt,
    brief: goal,
    context: {
      goals: goal,
      constraints:
        persistent || selfHosted
          ? 'Build locally, with offline tests and the supplied API contract. Peyton supplies authenticated hosted storage. Only Peyton publishes the verified result. Never include credentials, real data or external services in the code.'
          : cloud
            ? 'Build locally with offline tests and the supplied API contract. Only Peyton may publish the public demo after verification. No external actions, real data or accounts in the app.'
            : 'Local build only. Use the existing toolchain and offline tests. No paid calls, real accounts, worker deployment or external actions. Peyton hosts the verified static web delivery on this Mac.',
      references: previous ? 'Previous build goal: ' + previous.brief : ''
    },
    goalProject: true,
    ...product,
    ...(cloud ? { goalCloud: true, cloudTeam: cloud, goalApi: true } : prior?.project.goalApi ? { goalApi: true } : {}),
    ...(selfHosted && prior && input[roadmapRequest] === true ? { goalRoadmapFeature: true } : {}),
    ...(selfHosted && prior && beforeCommit && input[architectureRequest]
      ? { goalArchitecture: input[architectureRequest] }
      : {}),
    ...(selfHosted ? { goalSelfHosted: true, goalApi: true, goalPersistent: true } : {}),
    ...(persistent
      ? {
          goalPersistent: true,
          cloudRoot: baseRelease?.root ?? projectId,
          ...(baseRelease ? { cloudBaseVersion: baseRelease.versionId } : {})
        }
      : {}),
    inheritedTests: prior?.tests ?? 0,
    initialTree: treeFingerprint(prior?.files ?? {}),
    localWorkers: true,
    ...(family
      ? { goalFamilyId: family, goalWorkerCap }
      : beforeCommit && input[portfolioRequest]
        ? { goalWorkerCap: input[portfolioRequest] }
        : {}),
    ...(previous ? { previousProjectId: previous.id } : {}),
    autonomy: 'L3',
    isolation: 'ticket',
    folderAccess: folderGrant(null, path, 'read-write'),
    decisions: [],
    documentation: [],
    runTimeLimitMinutes: null,
    testProfile: goalTestProfile(product.goalRuntime)
  };
  {
    try {
      if (checkReady(app, workspace, family) !== provider) throw fail('Worker availability changed.', 409);
      if (beforeCommit) beforeCommit(projectId);
    } catch (error) {
      // The private folder has not been published or handed to a worker.
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }
  app.store.put('projects', project);
  if (input.care)
    app.store.put('local_settings', {
      id: 'goal-care:' + projectId,
      enabled: true,
      generation: 1,
      initialWorkers: goalWorkerCap,
      ...(input.roadmap ? { roadmap: true, ...(input.continuous ? { continuous: true } : {}) } : {})
    });
  try {
    const run = await app.startRun({
      type: 'scope',
      projectId,
      provider,
      brief: goal,
      [goalRequest]: { maxMinutes, maxTokens }
    });
    return { projectId, runId: run.id };
  } catch (error) {
    // Leave the request visible, but never schedule a failed launch.
    app.store.put('projects', { ...project, goalError: error.message });
    throw error;
  }
}

// The host derives prerequisites from the original plan and chooses execution
// policy and the worker cannot add tools, workspace paths or privileged phases.
export function importGoal(app, run) {
  const { store } = app;
  try {
    store.atomic(() => {
      const project = store.get('projects', run.projectId);
      if (
        !project.goalProject ||
        run.imported ||
        run.status !== 'succeeded' ||
        store.get('runs', run.id).imported ||
        JSON.stringify(project) !== JSON.stringify(run.context.project) ||
        store.where('tickets', 'projectId', project.id).length ||
        checkReady(app, project.workspace, managedFamily(store, project), true) !== run.provider
      )
        throw fail('Plan changed or dispatch paused. Nothing was queued.', 409);
      const spent = runTokens(run);
      if (
        !spent ||
        spent >= run.goal.maxTokens ||
        Date.now() - Date.parse(run.startedAt) >= run.goal.maxMinutes * 60000
      )
        throw fail('Planning usage is unknown or the goal budget was exhausted.', 409);
      const { tickets, changes } = structureGoal(run, project, spent);
      const ids = [];
      for (const [i, draft] of tickets.entries()) {
        const final = i === tickets.length - 1;
        const ticket = store.newTicket(project, { ...goalDraft(draft, final, project), provider: run.provider });
        store.put('tickets', {
          ...ticket,
          goalRunId: run.id,
          goalFinal: final,
          ...(changes.some((c, offset) => c.original + offset === i + 1) ? { goalPreparation: true } : {}),
          ...(draft.dependsOn != null ? { goalGraph: true } : {}),
          goalPosition: {
            index: i + 1,
            total: tickets.length,
            next: tickets[i + 1]?.title ?? null
          },
          status: 'ready',
          ...(draft.concurrent ? { concurrent: { paths: [...draft.concurrent.paths] } } : {}),
          dependencies: goalDependencies(tickets, ids, i)
        });
        ids.push(ticket.id);
      }
      const structure = identifyChanges(changes, ids);
      store.put('runs', { ...run, ...structure, imported: true, importedTicketIds: ids });
      const mission = app.autopilot.start(project.id, { ...run.goal, subscriptionOnly: true, localWorkers: true });
      store.put('local_settings', {
        ...mission,
        ...structure,
        goalRunId: run.id,
        roadmap: goalRoadmap(ids.map(id => store.get('tickets', id))),
        budget: { spent, startedAt: run.startedAt },
        scoped: true
      });
    });
  } catch (error) {
    store.put('runs', { ...run, goalError: error.message });
    app.notifyUpdate({
      key: 'goal:' + run.id + ':held',
      workspace: run.context.project.workspace,
      kind: 'attention',
      title: 'Goal planning stopped',
      message: error.message
    });
  }
}

export function createGoalDelivery(app) {
  let active;
  async function deliver(state, project, tickets, signal) {
    const { store } = app;
    const plan = store.get('runs', state.goalRunId);
    if (
      !plan.imported ||
      JSON.stringify(plan.importedTicketIds) !== JSON.stringify(state.ticketIds) ||
      JSON.stringify(project) !== JSON.stringify(plan.context.project)
    )
      throw fail('The project or the delivery plan changed.', 409);
    const drafts = checkExecutionPlan(plan, state, project);
    if (drafts.length !== tickets.length || fingerprint(await inventory(project.path)) !== project.initialTree)
      throw fail('Original goal source or plan changed.', 409);
    const receipts = [];
    let minimumGoalTests = project.inheritedTests ?? 0;
    for (const [i, t] of tickets.entries()) {
      signal.throwIfAborted();
      if (!matchesGoalTicket(plan, project, t, i)) throw fail('A goal ticket changed since planning.', 409);
      const history = store.where('runs', 'ticketId', t.id);
      const unresolved = [];
      const base = await goalBaseTree(store, project, t, unresolved);
      if (unresolved.length) throw fail('Unresolved integration edits in ' + t.title, 409);
      let expected = base;
      for (const edit of history.filter(r => r.type === 'execute' && r.allowEdits)) {
        if (edit.goalChange?.before !== expected) throw fail('The build changed outside a recorded edit.', 409);
        expected = edit.goalChange.after;
      }
      const stamp = verificationStamp(t, history);
      const check = await passingChecks(ticketView(project, t), t, history);
      const report = history.find(r => r.id === check?.runId)?.report;
      const count = report?.checks[0]?.tests?.count;
      if (
        !Number.isSafeInteger(count) ||
        count <= 0 ||
        count < goalTestFloor(store, project, t) ||
        (project.goalWeb && t.goalFinal && !report.checks.some(c => c.kind === 'browser-ui' && c.passed)) ||
        !verifiedForDependents(t) ||
        !stamp ||
        !('tree' in stamp) ||
        stamp.tree !== expected ||
        stamp.reviewRunId !== t.verified.reviewRunId ||
        !check ||
        check.runId !== stamp.checksRunId ||
        t.goalRunId !== plan.id ||
        !t.workCopy ||
        workspacePaths(app.dataDir, project.id, t.id, project.path).tree !== t.workCopy.path
      )
        throw fail('Missing or stale independent evidence for ' + t.title, 409);
      minimumGoalTests = count;
      const privateImport = reviewedImport(history, stamp);
      receipts.push({
        ticketId: t.id,
        dependencies: t.dependencies,
        base,
        revision: t.revision,
        tests: count,
        ...(privateImport ? { privateImport } : {}),
        ...stamp
      });
    }
    const source = tickets.at(-1).workCopy.path;
    const root = dirname(project.path);
    const files = await inventory(source);
    if (fingerprint(files) !== store.get('runs', receipts.at(-1).checksRunId).report.tree)
      throw fail('Final source changed since verification.', 409);
    if (!files['README.md']?.size) throw fail('Missing build instructions.', 409);
    let architecture;
    if (project.goalArchitecture) {
      const evidence = await architectureEvidence(project, source, fingerprint(files));
      if (!evidence.architecture || minimumGoalTests <= project.inheritedTests)
        throw fail(evidence.error ?? 'Missing new regression coverage for the extraction.', 409);
      architecture = evidence.architecture;
    }
    const stage = await mkdtemp(join(root, '.checking-'));
    const output = await mkdtemp(join(root, '.evidence-'));
    const clean = await mkdtemp(join(root, '.delivery-'));
    try {
      await copySnapshot(source, stage, files);
      if (project.goalSelfHosted) {
        const migration = await checkRecordFields(project, stage, fingerprint(files));
        if (migration) throw fail(migration, 409);
      }
      if (project.goalRoadmapFeature) {
        const regression = await featureJourney(project, stage);
        if (regression) throw fail(regression, 409);
      }
      const { report } = await runVerification({
        ...app.verificationOptions,
        project: { ...project, path: stage },
        minimumGoalTests,
        signal,
        outputDirectory: output,
        workspace: app.dataDir,
        onEvent: () => {}
      });
      const hash = fingerprint(files);
      const team = report.checks?.find(c => c.kind === 'team-workflow' && c.passed);
      if (
        (project.goalWeb &&
          project.goalApi &&
          project.goalPersistent &&
          (project.goalSelfHosted || project.goalCloud) &&
          !team) ||
        !observedChecks(report) ||
        fingerprint(await inventory(stage)) !== hash ||
        fingerprint(await inventory(source)) !== hash
      )
        throw fail('The clean build changed or its regression tests did not pass.', 409);
      await copySnapshot(source, clean, files);
      const path = join(root, 'Build');
      const current = app.autopilot.status(project.id);
      const history = store.where('runs', 'projectId', project.id);
      if (
        signal.aborted ||
        app.closing ||
        app.queue.preferences().paused ||
        current.runId !== state.runId ||
        current.status !== 'running' ||
        JSON.stringify(store.get('projects', project.id)) !== JSON.stringify(project) ||
        JSON.stringify(store.get('runs', plan.id)) !== JSON.stringify(plan) ||
        !goalBudgetKnown(current, history) ||
        !missionBudgetAllows(current, history) ||
        tickets.some(t => JSON.stringify(store.get('tickets', t.id)) !== JSON.stringify(t))
      )
        throw fail('Delivery was interrupted.', 409);
      await rename(clean, path);
      return {
        path,
        hash,
        receipts,
        at: now(),
        tests: report.checks[0].tests,
        ...(team ? { team: { writes: team.writes, sharedTextChecks: team.sharedTextChecks } } : {}),
        ...(architecture ? { architecture } : {}),
        files: Object.keys(files).length,
        ...(project.goalWeb
          ? { viewports: report.checks.find(c => c.kind === 'browser-ui').viewports.map(v => v.name) }
          : {})
      };
    } finally {
      await rm(clean, { recursive: true, force: true });
      await rm(stage, { recursive: true, force: true });
      await rm(output, { recursive: true, force: true });
    }
  }
  return {
    finish(state, project, tickets, write, stop, report) {
      const family = managedFamily(app.store, project);
      if (
        active ||
        app.maintenance ||
        (app.hasActive() && (!family || !canShareCoordinator(app, family))) ||
        app.writesInFlight ||
        app.closing ||
        app.queue.preferences().paused
      )
        return;
      if (state.packaging) return stop(project.id, 'Delivery interrupted. Check the latest build before resuming.');
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        Math.max(1, Date.parse(state.budget.startedAt) + state.limits.maxMinutes * 60000 - Date.now())
      );
      app.missionCheck = { projectId: project.id, runId: state.runId, controller };
      write(project.id, { packaging: true });
      const operation = async () => {
        const delivery = await deliver(state, project, tickets, controller.signal);
        if (controller.signal.aborted || app.autopilot.status(project.id)?.status !== 'running')
          throw fail('Delivery interrupted.', 409);
        write(project.id, {
          packaging: false,
          delivery,
          ...(project.goalCloud ? { cloud: { status: 'publishing' } } : {}),
          status: 'finished',
          finishedAt: now(),
          report: report(state)
        });
        if (project.goalWeb && app.deployments) await app.deployments.deploy(project.id, project.workspace);
        const cloud =
          project.goalCloud && project.goalPersistent
            ? await deployPersistent(app, project, delivery, controller.signal)
            : project.goalCloud
              ? await publishCloud(app, project, delivery, controller.signal)
              : null;
        if (cloud && app.autopilot.status(project.id)?.runId === state.runId) recordRelease(app, project, cloud, write);
        app.notifyUpdate({
          key: 'goal:' + state.runId + ':ready',
          workspace: project.workspace,
          kind: cloud && cloud.status !== 'live' ? 'attention' : 'complete',
          title: cloud
            ? cloud.status === 'live'
              ? project.goalPersistent
                ? 'Hosted app verified'
                : 'Public app verified'
              : cloud.status === 'rolled-back'
                ? 'Previous release restored'
                : 'Local build ready · deployment blocked'
            : 'Build delivered',
          message: project.name + ' · ' + (cloud?.url ?? delivery.path)
        });
      };
      // Only local, isolated managed goals can finish alongside a peer.
      // Keep backup/restore exclusive and expose one abortable final check.
      const key = 'delivery:' + project.id;
      if (family) app.active.set(key, controller);
      active = (family ? operation() : app.maintain(operation, { resetConnector: false }))
        .catch(error => {
          const latest = app.autopilot.status(project.id);
          if (latest?.runId !== state.runId) return;
          if (latest.status === 'running') stop(project.id, 'Build held. ' + error.message);
          else if (latest.cloud?.status === 'publishing')
            write(project.id, {
              cloud: { status: 'blocked', reason: 'Public deployment interrupted. Check Spacefast before retrying.' }
            });
        })
        .finally(() => {
          clearTimeout(timer);
          if (family) app.active.delete(key);
          app.missionCheck = null;
          active = null;
          app.queue.kick();
          app.autopilot.kick();
        });
    },
    close() {
      if (active) app.missionCheck.controller.abort();
      return active;
    }
  };
}

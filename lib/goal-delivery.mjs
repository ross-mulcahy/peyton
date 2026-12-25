import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdir, mkdtemp, realpath, readFile, lstat, writeFile, rm, rename } from 'node:fs/promises';
import { choice, fail, id, now, text } from './store.mjs';
import { reviewSettings } from './code-review.mjs';
import { capabilities } from './providers.mjs';
import { folderGrant } from './folder-access.mjs';
import { runTokens, missionBudgetAllows } from './mission-budget.mjs';
import { observedChecks } from './review-proof.mjs';
import { scanFolder, workspacePaths, treeFingerprint } from './ticket-workspace.mjs';
import { testProfile, runVerification, confined, passingChecks } from './verification.mjs';
import { ticketView } from './ticket-folder.mjs';
import { verifiedForDependents, verificationStamp } from './autonomy.mjs';
import { stepCriteria } from './build-steps.mjs';

// This key is local to the host. A normal scope request cannot opt itself into dispatch.
export const goalRequest = Symbol('goalRequest');
const digest = value => createHash('sha256').update(value).digest('hex');
const limits = { files: 5000, bytes: 64 * 1024 * 1024 };
const inventory = async folder => {
  if ((await realpath(folder)) !== folder) throw fail('Build folder changed.', 409);
  return scanFolder(folder, { limits });
};
const fingerprint = treeFingerprint;

export function goalBudgetKnown(mission, history) {
  return !history.some(
    run => run.missionId === mission.runId && run.status !== 'running' && run.type !== 'verification' && !runTokens(run)
  );
}

async function copySnapshot(source, target, files) {
  for (const [name, file] of Object.entries(files)) {
    const path = await confined(source, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.size) throw fail('Invalid build input.', 409);
    const bytes = await readFile(path);
    if (digest(bytes) !== file.sha256) throw fail('Build input changed during delivery.', 409);
    await mkdir(dirname(join(target, name)), { recursive: true, mode: 0o700 });
    await writeFile(join(target, name), bytes, { flag: 'wx', mode: file.mode });
  }
  if (fingerprint(await inventory(target)) !== fingerprint(files))
    throw fail('Build copy differs from its source.', 409);
}

function checkReady(app, workspace) {
  if (
    app.closing ||
    app.maintenance ||
    app.hasActive() ||
    app.queue.preferences().paused ||
    app.store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running')
  )
    throw fail('Goal builds need idle, unpaused dispatch.', 409);
  const provider = goalProvider(app, workspace);
  if (!provider)
    throw fail('Goal builds need an enabled subscription coding worker and independent subscription review.', 409);
  return provider;
}
export function goalProvider(app, workspace) {
  const reviewer = reviewSettings(app.store);
  const provider = app
    .allowedProviders(workspace)
    .find(p => capabilities(p).localFiles && capabilities(p).billing === 'subscription' && capabilities(p).commandLog);
  return provider && reviewer.enabled && ['auto', provider].includes(reviewer.provider) ? provider : null;
}

async function priorBuild(app, projectId, workspace) {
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
  const files = await inventory(prior.path);
  if (fingerprint(files) !== prior.hash)
    throw fail('The delivered build has changed. Its evidence cannot be reused.', 409);
  return { project, files, path: prior.path };
}
export async function revealGoal(app, id, workspace) {
  const { path } = await priorBuild(app, id, workspace);
  await promisify(execFile)('/usr/bin/open', ['-R', join(path, 'README.md')], { timeout: 10000 });
  return { ok: true };
}
export async function startGoal(app, input) {
  const workspace = choice(input.workspace, ['personal', 'work'], 'Space');
  const provider = checkReady(app, workspace);
  const goal = text(input.goal, 'Goal', 8000, true);
  const maxTokens = input.maxTokens ?? 30000000,
    maxMinutes = input.maxMinutes ?? 240;
  if (
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1000 ||
    maxTokens > 30000000 ||
    !Number.isInteger(maxMinutes) ||
    maxMinutes < 1 ||
    maxMinutes > 240
  )
    throw fail('Use 1–240 minutes and 1,000–30,000,000 tokens.');
  const projectId = id(),
    name = text(input.name ?? '', 'Build name', 100) || goal.replace(/\s+/g, ' ').slice(0, 70);
  const prior = input.previousProjectId ? await priorBuild(app, input.previousProjectId, workspace) : null;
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
        'Local build only. Use the existing toolchain and offline tests. No paid calls, real accounts, deployment or external actions.',
      references: previous ? 'Previous build goal: ' + previous.brief : ''
    },
    goalProject: true,
    initialTree: treeFingerprint(prior?.files ?? {}),
    localWorkers: true,
    ...(previous ? { previousProjectId: previous.id } : {}),
    autonomy: 'L3',
    isolation: 'ticket',
    folderAccess: folderGrant(null, path, 'read-write'),
    decisions: [],
    documentation: [],
    runTimeLimitMinutes: null,
    testProfile: testProfile({
      version: 1,
      commands: [
        { name: 'Product regression tests', kind: 'test', argv: [process.execPath, '--test'], timeoutSeconds: 180 }
      ]
    })
  };
  if (checkReady(app, workspace) !== provider) throw fail('Worker availability changed.', 409);
  app.store.put('projects', project);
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

// Ordered slices form one cumulative candidate. The host chooses the execution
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
        checkReady(app, project.workspace) !== run.provider
      )
        throw fail('Plan changed or dispatch paused. Nothing was queued.', 409);
      const spent = runTokens(run);
      if (
        !spent ||
        spent >= run.goal.maxTokens ||
        Date.now() - Date.parse(run.startedAt) >= run.goal.maxMinutes * 60000
      )
        throw fail('Planning usage is unknown or the goal budget was exhausted.', 409);
      if (run.result.tickets.length > 8) throw fail('The build plan exceeds the eight-ticket limit.');
      const ids = [];
      for (const [i, draft] of run.result.tickets.entries()) {
        const final = i === run.result.tickets.length - 1;
        const criteria = stepCriteria(draft);
        if (!criteria.length || criteria.length > 39 || !draft.requirements.trim())
          throw fail('Every implementation ticket needs requirements and observable acceptance criteria.');
        if (final)
          criteria.push(
            'AC' +
              (criteria.length + 1) +
              ': The complete product meets the original goal through its real entry point, with a runnable regression test and README.md launch instructions.'
          );
        const ticket = store.newTicket(project, {
          title: draft.title,
          requirements: draft.requirements + (final ? '\nFull customer goal (verbatim)\n' + project.brief : ''),
          acceptance: criteria.join('\n'),
          riskFirst: draft.riskFirst,
          provider: run.provider,
          phases: ['Build']
        });
        store.put('tickets', {
          ...ticket,
          goalRunId: run.id,
          goalFinal: final,
          status: 'ready',
          dependencies: ids.slice(-1)
        });
        ids.push(ticket.id);
      }
      store.put('runs', { ...run, imported: true, importedTicketIds: ids });
      const mission = app.autopilot.start(project.id, { ...run.goal, subscriptionOnly: true, localWorkers: true });
      store.put('local_settings', {
        ...mission,
        goalRunId: run.id,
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
    const receipts = [];
    for (const [i, t] of tickets.entries()) {
      const history = store.where('runs', 'ticketId', t.id);
      let expected = receipts.at(-1)?.tree ?? project.initialTree;
      for (const edit of history.filter(r => r.type === 'execute' && r.allowEdits)) {
        if (edit.goalChange?.before !== expected) throw fail('The build changed outside a recorded edit.', 409);
        expected = edit.goalChange.after;
      }
      const stamp = verificationStamp(t, history);
      const check = await passingChecks(ticketView(project, t), t, history);
      if (
        !verifiedForDependents(t) ||
        !stamp ||
        !('tree' in stamp) ||
        stamp.tree !== expected ||
        stamp.reviewRunId !== t.verified.reviewRunId ||
        !check ||
        check.runId !== stamp.checksRunId ||
        t.goalRunId !== plan.id ||
        t.workCopy?.basedOn !== (tickets[i - 1]?.id ?? null) ||
        workspacePaths(app.dataDir, project.id, t.id, project.path).tree !== t.workCopy.path
      )
        throw fail('Missing or stale independent evidence for ' + t.title, 409);
      receipts.push({ ticketId: t.id, revision: t.revision, ...stamp });
    }
    const source = tickets.at(-1).workCopy.path;
    const root = dirname(project.path);
    const files = await inventory(source);
    if (fingerprint(files) !== store.get('runs', receipts.at(-1).checksRunId).report.tree)
      throw fail('Final source changed since verification.', 409);
    if (!files['README.md']?.size) throw fail('Missing build instructions.', 409);
    const stage = await mkdtemp(join(root, '.checking-'));
    const output = await mkdtemp(join(root, '.evidence-'));
    const clean = await mkdtemp(join(root, '.delivery-'));
    try {
      await copySnapshot(source, stage, files);
      const { report } = await runVerification({
        ...app.verificationOptions,
        project: { ...project, path: stage },
        signal,
        outputDirectory: output,
        workspace: app.dataDir,
        onEvent: () => {}
      });
      const hash = fingerprint(files);
      if (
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
        !goalBudgetKnown(current, history) ||
        !missionBudgetAllows(current, history) ||
        tickets.some(t => JSON.stringify(store.get('tickets', t.id)) !== JSON.stringify(t))
      )
        throw fail('Delivery was interrupted.', 409);
      await rename(clean, path);
      return { path, hash, receipts, at: now(), tests: report.checks[0].tests, files: Object.keys(files).length };
    } finally {
      await rm(clean, { recursive: true, force: true });
      await rm(stage, { recursive: true, force: true });
      await rm(output, { recursive: true, force: true });
    }
  }
  return {
    finish(state, project, tickets, write, stop, report) {
      if (
        active ||
        app.maintenance ||
        app.hasActive() ||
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
      active = app
        .maintain(
          async () => {
            const delivery = await deliver(state, project, tickets, controller.signal);
            if (controller.signal.aborted || app.autopilot.status(project.id)?.status !== 'running')
              throw fail('Delivery interrupted.', 409);
            write(project.id, {
              packaging: false,
              delivery,
              status: 'finished',
              finishedAt: now(),
              report: report(state)
            });
            app.notifyUpdate({
              key: 'goal:' + state.runId + ':ready',
              workspace: project.workspace,
              kind: 'complete',
              title: 'Build delivered',
              message: project.name + ' · ' + delivery.path
            });
          },
          { resetConnector: false }
        )
        .catch(error => {
          if (app.autopilot.status(project.id)?.status === 'running') stop(project.id, 'Build held. ' + error.message);
        })
        .finally(() => {
          clearTimeout(timer);
          app.missionCheck = null;
          active = null;
        });
    },
    close() {
      if (active) app.missionCheck.controller.abort();
      return active;
    }
  };
}

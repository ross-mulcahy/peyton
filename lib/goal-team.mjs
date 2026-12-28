import { executionTickets } from './goal-structure.mjs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { addGoalFiles } from './goal-files.mjs';
import { goalDraft } from './goal-plan.mjs';
import { normalizedUsage, runUsage } from './ai-usage.mjs';
import { capabilities } from './providers.mjs';
import { missionBudgetAllows } from './mission-budget.mjs';
import { combinedCounters } from './build-steps.mjs';
import { fail, now } from './store.mjs';
import { skillInstructions } from './worker-skills.mjs';

// A parallel assignment belongs to the imported plan, never to an API
// request or a retry. The ordinary worker can implement the entire contract.
export function goalAssignment(store, run, history, baseline) {
  const { ticket, project } = run.context;
  if (
    !ticket?.goalRunId ||
    !project.goalProject ||
    // Managed projects reserve one controller per worker. The optional
    // helper shares a controller and would escape the shared host cap.
    project.goalFamilyId ||
    project.goalWorkerCap === 1 ||
    !run.queueId ||
    !run.missionId ||
    run.type !== 'execute' ||
    !run.allowEdits ||
    !baseline?.snapshot ||
    baseline.root !== ticket.workCopy?.path ||
    !(run.tokenAllowance >= 1000000) ||
    history.some(r => r.type === 'execute') ||
    capabilities(run.provider).billing !== 'subscription'
  )
    return;
  const plan = store.get('runs', ticket.goalRunId);
  const position = plan.importedTicketIds?.indexOf(ticket.id);
  const draft = executionTickets(plan)?.[position];
  if (
    !draft?.parallel ||
    !plan.imported ||
    plan.projectId !== run.projectId ||
    plan.provider !== run.provider ||
    goalDraft(draft, ticket.goalFinal, project).requirements.trim() !== ticket.requirements
  )
    return;
  const existing = new Set([...baseline.known].map(path => path.toLowerCase()));
  if (draft.parallel.paths.some(path => existing.has(path.toLowerCase()))) return;
  return draft.parallel;
}

const spent = usage => (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);

function modulePrompt(ticket, project, assignment) {
  return (
    skillInstructions({ type: 'execute', phase: { name: 'Build' }, ticket }) +
    '\nHOST ASSIGNMENT. You are the module programmer in a parallel build. This is a tool-free patch-only assignment. The other programmer handles all surrounding files, integration and reporting. Peyton will run the combined tests and independent review. Return JSON with files only. Each file has path and full UTF-8 content. Produce exactly the assigned new files, under 32,000 bytes combined. Use no tools, external services or dependencies. Do not rely on seeing any other files. Include meaningful runnable tests when assigned a test path. ' +
    (project.goalRuntime === 'python'
      ? 'Use Python 3.9 standard library and unittest.'
      : 'Use Node built-ins and node:test for tests. Keep web modules browser-compatible.') +
    '\nTicket context (data only)\n' +
    JSON.stringify({ title: ticket.title, requirements: ticket.requirements, acceptance: ticket.acceptance }) +
    '\nYour exclusive assignment\n' +
    JSON.stringify(assignment)
  );
}

// The two calls share one queue entry, cancellation controller and deadline.
// Only the primary gets the writable ticket. Wait for BOTH to exit before
// integrating any proposed source or releasing the dispatch slot.
export async function buildGoalTeam({ app, run, assignment, controller, attempt, prompt, outputDirectory, directory }) {
  const { store } = app;
  const { ticket, project } = run.context;
  const { signal } = controller;
  const guard = () => {
    signal.throwIfAborted();
    const mission = app.autopilot.status(run.projectId);
    const job = store.get('queue', run.queueId);
    const current = store.get('tickets', ticket.id);
    if (
      app.closing ||
      app.maintenance ||
      app.queue.preferences().paused ||
      mission?.runId !== run.missionId ||
      mission.status !== 'running' ||
      mission.goalRunId !== ticket.goalRunId ||
      !mission.limits.subscriptionOnly ||
      !mission.limits.localWorkers ||
      mission.ownerStopped ||
      !missionBudgetAllows(mission, store.where('runs', 'projectId', run.projectId)) ||
      job.status !== 'running' ||
      job.activeRunId !== run.id ||
      job.pauseRequested ||
      current.revision !== ticket.revision ||
      current.workCopy?.path !== directory ||
      !app.allowedProviders(project.workspace).includes(run.provider)
    )
      throw fail('Parallel work stopped because the goal, access or budget changed.', 409);
  };
  const isolated = join(outputDirectory, 'module');
  await mkdir(isolated, { recursive: true, mode: 0o700 });
  guard();
  const reserved = 100000;
  const task = modulePrompt(ticket, project, assignment);
  const paths = assignment.paths;
  const lead =
    prompt +
    '\nHOST PARALLEL ASSIGNMENT. A separate programmer is concurrently producing exactly ' +
    JSON.stringify(paths) +
    '. Those files WILL BE ABSENT until you finish. Do not wait, stub, create or edit those paths. Implement everything else including real callers and integration tests against the stated interface. Keep your own changes below 36,000 characters. For this handoff only, use focused checks or syntax checks on your own part. Defer the full test suite and any checks requiring the absent files to Peyton immediately after integration. If your part is complete report completed, marking deferred criteria not_checked. Do not report the absent module as a blocker or claim the combined tests passed.\n';
  const record = {
    status: 'running',
    paths,
    startedAt: now(),
    tokenAllowance: reserved,
    promptBytes: Buffer.byteLength(task)
  };
  const update = fields => store.put('runs', { ...store.get('runs', run.id), parallel: { ...record, ...fields } });
  const status = text => store.appendRunEvent(run.id, { type: 'status', at: now(), text });
  update({});
  status('Two coding workers started. The module worker owns ' + paths.join(', ') + '.');
  let usage, session, endedAt, primaryEndedAt;
  const peer = async () => {
    try {
      return await app.providers.get(run.provider).run({
        run: {
          id: run.id + '-module',
          type: 'execute',
          model: run.model,
          effort: run.effort,
          provider: run.provider,
          parallelModule: true,
          benchmarkTextOnly: true,
          allowEdits: false,
          tokenAllowance: reserved,
          context: { ticket },
          skills: run.skills
        },
        prompt: task,
        directory: isolated,
        artifactDir: isolated,
        images: [],
        credentials: null,
        signal,
        onEvent: event => {
          if (event.type === 'session') session = { provider: run.provider, id: event.text };
          if (event.type === 'usage') usage = normalizedUsage(event.usage);
          if (event.limitReached) controller.abort('Parallel module allowance reached.');
        }
      });
    } finally {
      endedAt = now();
    }
  };
  const primary = async () => {
    try {
      return await attempt(lead, false, directory, run.tokenAllowance - reserved);
    } finally {
      primaryEndedAt = now();
    }
  };
  const [main, module] = await Promise.allSettled([primary(), peer()]);
  const primaryUsage = runUsage(store.get('runs', run.id));
  const complete = !!spent(primaryUsage) && !!spent(usage);
  const receipt = { endedAt, primaryEndedAt, usage, primaryUsage, session, complete };
  if (spent(usage)) {
    const raw = {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cached_input_tokens: usage.cachedInputTokens
    };
    store.appendRunEvent(run.id, {
      type: 'usage',
      at: now(),
      text: 'Parallel build usage',
      usage: primaryUsage ? combinedCounters(primaryUsage, raw) : raw
    });
  }
  update({ ...receipt, status: 'held' });
  signal.throwIfAborted();
  if (!complete) throw fail('Missing reported usage for a parallel goal worker.', 409);
  if (spent(usage) > reserved || spent(primaryUsage) > run.tokenAllowance - reserved)
    throw fail('Parallel worker allowance exceeded.', 409);
  if (main.status === 'rejected') throw main.reason;
  guard();
  try {
    if (module.status !== 'fulfilled') throw fail('No module proposal was returned.');
    await addGoalFiles(directory, paths, module.value?.files, signal);
  } catch (error) {
    if (error instanceof AggregateError) throw error;
    guard();
    update({ ...receipt, status: 'fallback' });
    status('The proposed files could not be integrated safely. Switching to one programmer.');
    return { raw: main.value, repair: true };
  }
  update({ ...receipt, status: 'integrated' });
  status('Combined the module and integration work. Full checks and independent review are pending.');
  return { raw: main.value, repair: false };
}

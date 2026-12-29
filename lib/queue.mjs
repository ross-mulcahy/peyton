import { customerProgress } from './customer-outcome.mjs';
import { projectGrant, queueApproval } from './project-allowance.mjs';
import { insertRegression } from './goal-restructure.mjs';
import { browserRetry, advanceSubtask } from './goal-subtasks.mjs';
import { goalRepairPlan, goalExecution } from './goal-replan.mjs';
import { regressionPlan } from './regression-update.mjs';
import { heldVerification, routeMessage, localReviewCheck } from './verification-routing.mjs';
import { checkpointCandidate, stageCheckpoint } from './checkpoint-review.mjs';
import { observationOnly, observationReason } from './code-review.mjs';
import {
  verificationAssessment,
  unitBudgetHold,
  correctionHold,
  ticketBudgetReason,
  explorationReason,
  workerYielded,
  missionBudgetAllows,
  outcomeScope,
  unitRepairProgress,
  checkAttemptsHold,
  subscriptionOnly
} from './mission-budget.mjs';
import { ticketView, hasWorkspace, isolated } from './ticket-folder.mjs';
import { workflowState } from './ai-efficiency.mjs';
import { liveWaiting, livePlan } from './live-confirmation.mjs';
import { verificationPhase, currentVerification, evidenceFingerprint } from './verification.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { createHash } from 'node:crypto';
import { id, now, fail, choice } from './store.mjs';
import { assignment, blockers, prerequisites } from './planning.mjs';
import { dispatchHold } from './dispatch-plan.mjs';
import { completionRecord } from './completion.mjs';
import { queueMode, dispatchBlockers, autopilot, stampVerification } from './autonomy.mjs';
import { prioritizeGoalJobs, verifiedGoalAncestors, verifiedGoalInput } from './goal-roadmap.mjs';
import { capabilities, meteredProviders } from './providers.mjs';
import { permissionAdded } from './project-permissions.mjs';
import { isWorkBusy } from './work-busy.mjs';
import { connectorBlocksWork } from './app-connector.mjs';
export const terminalJobs = ['completed', 'cancelled'];
export const maxCheckFixAttempts = 2;
// What a queue entry was approved against. Screenshots are context for the
// next run, not a plan change, so attaching one does not pause queued work.
// Project settings that change how work runs, not what it is: changing them must not pause queued work
// (Gmail run L36: turning on ticket isolation paused 14 queued entries).
export const runSettingFields = ['updatedAt', 'isolation', 'runTimeLimitMinutes', 'signing', 'autonomy', 'integration'];
const planProject = (project, priorIntegration) =>
  Object.fromEntries(
    Object.entries(project ?? {}).filter(
      ([key]) => !runSettingFields.includes(key) || (priorIntegration && key === 'integration')
    )
  );
export function planSignature(ticket, project, { screenshots = false, legacy = false, priorIntegration = false } = {}) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        project: legacy ? project : planProject(project, priorIntegration),
        ticket: {
          id: ticket.id,
          revision: ticket.revision,
          title: ticket.title,
          requirements: ticket.requirements,
          acceptance: ticket.acceptance,
          ...(ticket.riskFirst ? { riskFirst: ticket.riskFirst } : {}),
          provider: ticket.provider,
          dependencies: ticket.dependencies,
          ...(ticket.goalGraph ? { goalGraph: ticket.goalGraph } : {}),
          ...(ticket.concurrent ? { concurrent: ticket.concurrent } : {}),
          notes: ticket.notes,
          ...(screenshots ? { screenshots: ticket.screenshots } : {}),
          phases: ticket.phases.map(p => ({ id: p.id, name: p.name, assignment: p.assignment }))
        }
      })
    )
    .digest('hex');
}
// A fresh assessment may adopt new notes while retaining the approved scope.
// Requirements, criteria, revision, assignments, dependencies and project access
// remain signed; a note is never silently adopted by the ordinary queue pump.
export const continuationSignature = (ticket, project) => planSignature({ ...ticket, notes: [] }, project);
// A ticket whose build is between its edits and Peyton's checks or review (or a
// fix for them) has unfinished work in the project folder. Another ticket must
// not build in that folder meanwhile, or the checks judge the wrong change.
export const midGate = ticket =>
  ticket.status !== 'done' &&
  (['checks_pending', 'review_pending', 'checks_failed', 'review_changes'].includes(ticket.condition) ||
    ticket.phases.some(p => p.status !== 'completed' && (p.checksPending || p.reviewPending)));
export function folderHolder(ticket, project, tickets, projects) {
  // A ticket with its own working copy is never affected by, and never affects, the shared folder.
  if (!project.path || midGate(ticket) || isolated(project) || hasWorkspace(ticket)) return null;
  const sameFolder = new Set(projects.filter(p => p.path === project.path).map(p => p.id));
  return (
    tickets.find(
      other => other.id !== ticket.id && sameFolder.has(other.projectId) && midGate(other) && !hasWorkspace(other)
    ) ?? null
  );
}
/**
 * Whether a queue entry still matches the current plan. Entries saved before v0.33.2 signed screenshots too,
 * and entries saved before v0.39.2 signed the whole project record.
 */
export function planUnchanged(job, ticket, project) {
  return (
    job.signature === planSignature(ticket, project) ||
    // v0.70 and earlier sometimes signed integration, even though it only
    // controls dispatch. Preserve field order and every other signed input.
    [true, false].some(
      integration => job.signature === planSignature(ticket, { ...project, integration }, { priorIntegration: true })
    ) ||
    job.signature === planSignature(ticket, project, { legacy: true }) ||
    job.signature === planSignature(ticket, project, { screenshots: true, legacy: true })
  );
}
export const planChangedReason = 'The ticket plan or project context changed. Review it and resume explicitly.';

// A verified dependency can still be an unapplied copy. More than one
// copy needs a checked combination. Keep this a dependency wait rather than
// discovering it as a launch failure after an unrelated ticket is paused.
export function queueBlockers(ticket, tickets, project) {
  if (project.goalProject && ticket.goalGraph === true && isolated(project)) {
    // The goal joiner revalidates the bytes before it combines these
    // copies. An accepted or unrelated ticket is not a verified input.
    return blockers(ticket, tickets, t => autopilot(project) && verifiedGoalInput(t, project.id, ticket.goalRunId));
  }
  const blocked = dispatchBlockers(ticket, tickets, project);
  if (
    blocked.length ||
    !isolated(project) ||
    hasWorkspace(ticket) ||
    (project.goalProject &&
      ticket.goalRunId &&
      ticket.dependencies.length === 2 &&
      ticket.dependencies.every(id =>
        tickets.some(t => t.id === id && !t.goalGraph && t.concurrent && t.goalRunId === ticket.goalRunId)
      )) ||
    (project.autonomy === 'L4' &&
      project.integration === true &&
      project.folderAccess?.mode === 'read-write' &&
      project.folderAccess.path === project.path)
  )
    return blocked;
  const ids = prerequisites(ticket);
  const copies = tickets.filter(t => ids.includes(t.id) && t.status !== 'done' && hasWorkspace(t));
  return copies.length > 1 ? copies : [];
}

export function createQueue({ store, startRun, canRun, dispatchReady = null, quote, cancelRun, notify }) {
  const wakeups = new Map();
  function wakeAfter(jobId, time) {
    if (closed || wakeups.has(jobId)) return;
    const timer = setTimeout(
      () => {
        wakeups.delete(jobId);
        kick();
      },
      Math.max(1, Math.min(60000, time - Date.now()))
    );
    timer.unref();
    wakeups.set(jobId, timer);
  }
  let pumping = false,
    repump = false,
    closed = false,
    scheduled = false;
  const preferences = () =>
    (() => {
      try {
        return store.get('local_settings', 'queue');
      } catch {
        return { id: 'queue', paused: false };
      }
    })();
  const missionFor = projectId => {
    try {
      return store.get('local_settings', 'autopilot:' + projectId);
    } catch (error) {
      if (error.status !== 404) throw error;
      return null;
    }
  };
  const list = () => store.all('queue');
  // Size the next model reservation for work that can actually join it.
  // A blocked job can already be ready by the time its parent settles.
  function goalDemand(mission) {
    const tickets = store.where('tickets', 'projectId', mission.projectId);
    const byId = new Map(tickets.map(t => [t.id, t]));
    const verified = verifiedGoalAncestors(mission, byId);
    const ready = new Set();
    const jobs = store.where('queue', 'projectId', mission.projectId);
    const plan = mission.ticketIds.map(id => byId.get(id));
    const pressure =
      jobs.some(j => j.goalReplans?.length) &&
      plan.every(t => Array.isArray(t?.dependencies)) &&
      goalExecution(mission, plan, new Map(jobs.map(j => [j.ticketId, j])), verified).pressure;
    for (const job of jobs) {
      if (
        (pressure && !job.runIds?.length) ||
        job.missionId !== mission.runId ||
        !['queued', 'blocked'].includes(job.status) ||
        job.pauseRequested ||
        job.manualPause ||
        !mission.ticketIds.includes(job.ticketId)
      )
        continue;
      const ticket = byId.get(job.ticketId);
      if (
        ticket?.goalGraph === true &&
        ticket.goalRunId === mission.goalRunId &&
        !ticket.questions.some(q => !q.answer) &&
        !reviewUnresolved(ticket) &&
        ticket.phases.some(p => p.status !== 'completed') &&
        ticket.dependencies.every(parent => verified.has(parent))
      )
        ready.add(ticket.id);
    }
    return ready.size;
  }
  const current = ticketId => list().find(job => job.ticketId === ticketId && !terminalJobs.includes(job.status));
  const save = (job, patch) => store.put('queue', { ...job, ...patch, updatedAt: now() });
  function onPermissionAdded(before, after) {
    if (!permissionAdded(before, after)) return;
    const tickets = new Map(store.where('tickets', 'projectId', before.id).map(ticket => [ticket.id, ticket]));
    for (const job of list().filter(job => job.projectId === before.id && !terminalJobs.includes(job.status))) {
      const ticket = tickets.get(job.ticketId);
      if (!ticket || !planUnchanged(job, ticket, before)) continue;
      // Future runs inherit the grant; the active run keeps its saved context.
      // Retain every pause and budget gate, but require a new paid estimate.
      save(job, {
        signature: planSignature(ticket, after),
        continuationSignature: continuationSignature(ticket, after),
        approval: null
      });
    }
    kick();
  }
  // waitingOn says what a paused entry waits for, so project autopilot can tell
  // a ticket it may skip ('owner': an answer, approval or review; 'external': a
  // blocker outside Peyton) from one that stops the project ('failure').
  function pause(job, reason, status = 'paused', waitingOn = 'owner') {
    if (job.status === status && job.reason === reason && job.waitingOn === waitingOn) return job;
    const next = save(job, { status, reason, approval: null, waitingOn });
    notify({
      key: `queue:${job.id}:${status}:${reason}`,
      workspace: job.workspace,
      ticketId: job.ticketId,
      kind: 'attention',
      title: 'Queue needs your attention',
      message: reason
    });
    return next;
  }
  function enqueue(input) {
    const ticket = store.get('tickets', input.ticketId),
      project = store.get('projects', ticket.projectId);
    if (ticket.status === 'done')
      throw fail('This ticket is already accepted. Reopen approved work before queuing it.', 409);
    if (current(ticket.id)) throw fail('This ticket is already in the queue. Open Queue to manage it.', 409);
    if (store.where('runs', 'ticketId', ticket.id).some(run => run.status === 'running'))
      throw fail('Wait for this ticket’s current run before queuing it.', 409);
    if (!ticket.phases.some(p => p.status !== 'completed')) throw fail('This ticket is ready for final review.');
    if (list().filter(job => !terminalJobs.includes(job.status)).length >= 100)
      throw fail('The queue is full (100 tickets).');
    const phase = ticket.phases.find(p => p.status !== 'completed');
    const first = assignment({
      provider: input.provider ?? phase.assignment?.provider ?? ticket.provider,
      model: input.model ?? phase.assignment?.model,
      effort: input.effort ?? phase.assignment?.effort
    });
    const grant = projectGrant(store, project.id);
    const defaultAccess = capabilities(first.provider ?? ticket.provider).toolLoop ? 'read-only' : 'inherit';
    const job = {
      id: id(),
      ticketId: ticket.id,
      projectId: project.id,
      workspace: ticket.workspace,
      mode: queueMode(project, choice(input.mode ?? 'continue', ['one', 'continue'], 'queue mode')),
      status: 'queued',
      reason: '',
      signature: planSignature(ticket, project),
      continuationSignature: continuationSignature(ticket, project),
      firstPhaseId: phase.id,
      first,
      ...(grant ? { executionGrant: grant.grantId } : {}),
      accessMode: choice(
        input.accessMode ??
          (input.allowEdits === undefined ? defaultAccess : input.allowEdits ? 'read-write' : 'read-only'),
        ['inherit', 'read-only', 'read-write'],
        'queue folder access'
      ),
      allowEdits: input.allowEdits === true,
      approval: null,
      runIds: [],
      createdAt: now(),
      updatedAt: now()
    };
    store.put('queue', job);
    kick();
    return job;
  }
  // Called inside the same transaction that applies an approved Resume assessment.
  // Only dispatch after commit; the ordinary pump retains all execution gates.
  function continueAfterDecision(ticketId, reviewId) {
    const ticket = store.get('tickets', ticketId),
      project = store.get('projects', ticket.projectId);
    const phase = ticket.phases.find(p => p.status !== 'completed');
    let job = current(ticketId);
    if (job?.status === 'running') throw fail('Wait for the current queue run before continuing.', 409);
    if (ticket.status === 'done' || !phase) {
      if (job && !ticket.questions.some(q => !q.answer) && !reviewUnresolved(ticket))
        save(job, {
          status: 'completed',
          reason: 'All phases are complete. Final acceptance is yours.',
          approval: null
        });
      kick();
      return null;
    }
    const previous = store
      .where('runs', 'ticketId', ticketId)
      .filter(r => ['execute', 'verification'].includes(r.type))
      .at(-1);
    const resumeRunId =
      previous?.type === 'execute' &&
      previous.phaseId === phase.id &&
      previous.revision === ticket.revision &&
      ['needs_input', 'blocked'].includes(previous.result?.outcome)
        ? previous.id
        : null;
    if (job)
      job = save(job, {
        status: 'queued',
        reason: '',
        signature: planSignature(ticket, project),
        continuationSignature: continuationSignature(ticket, project),
        firstPhaseId: phase.id,
        first: assignment(phase.assignment ?? { provider: ticket.provider }),
        approval: null,
        pauseRequested: false,
        manualPause: false,
        // The owner's decision answers whatever the entry was paused for.
        waitingOn: null,
        autopilotPaused: false,
        decisionReviewId: reviewId,
        resumeRunId
      });
    else
      job = save(enqueue({ ticketId, mode: 'continue', accessMode: 'inherit' }), {
        decisionReviewId: reviewId,
        resumeRunId
      });
    kick();
    return job;
  }
  // An owner rejection is already the decision to do rework. Queue it in the
  // same transaction as the saved feedback; no additional assessment is needed.
  function restartAfterReview(ticketId, reviewId) {
    const ticket = store.get('tickets', ticketId),
      project = store.get('projects', ticket.projectId),
      phase = ticket.phases.find(p => p.status !== 'completed');
    let job = current(ticketId);
    if (job?.status === 'running') throw fail('Wait for the current queue run before restarting.', 409);
    if (!phase) throw fail('Choose completed work to reopen before restarting.', 409);
    if (job)
      job = save(job, {
        status: 'queued',
        reason: '',
        signature: planSignature(ticket, project),
        continuationSignature: continuationSignature(ticket, project),
        firstPhaseId: phase.id,
        first: assignment(phase.assignment ?? { provider: ticket.provider }),
        approval: null,
        pauseRequested: false,
        manualPause: false,
        resumeRunId: null,
        activeRunId: null,
        rejectionReviewId: reviewId
      });
    else job = save(enqueue({ ticketId, mode: 'continue', accessMode: 'inherit' }), { rejectionReviewId: reviewId });
    kick();
    return job;
  }
  async function options(job, ticket, dispatch = false) {
    if (connectorBlocksWork(store.get('projects', ticket.projectId), ticket))
      throw fail('Blocked on Peyton: the approved app connector check must finish before this phase continues.', 409);
    const phase = ticket.phases.find(p => p.status !== 'completed');
    const selected = phase?.id === job.firstPhaseId ? job.first : assignment(phase?.assignment);
    const project = ticketView(store.get('projects', ticket.projectId), ticket);
    if (ticket.executionBlocker?.fingerprint === workflowState(ticket, project, await evidenceFingerprint(project)))
      throw fail(
        'Blocked on Peyton: ' +
          ticket.executionBlocker.reason +
          ' New evidence or an available capability is required before repeating verification.',
        409
      );
    if (
      ticket.reconciled?.grantId &&
      ticket.reconciled.revision === ticket.revision &&
      ticket.appConnector?.grantId === ticket.reconciled.grantId &&
      phase?.id === ticket.reconciled.phaseId
    ) {
      const current = await currentVerification(project, ticket, phase, store.where('runs', 'ticketId', ticket.id));
      if (current?.id !== ticket.reconciled.checkId)
        throw fail('Recovered evidence changed. Recheck the candidate before continuing.', 409);
    }
    const latest = store
      .where('runs', 'ticketId', ticket.id)
      .filter(r => ['execute', 'verification'].includes(r.type))
      .at(-1);
    const resumeWorker = Boolean(
      job.resumeRunId &&
      latest?.id === job.resumeRunId &&
      latest.phaseId === phase?.id &&
      latest.revision === ticket.revision
    );
    // Work that a worker reported complete still needs Peyton's own checks before the phase counts.
    if (phase?.reviewPending?.revision === ticket.revision && !resumeWorker)
      return { type: 'review', provider: 'auto', ticketId: ticket.id, queueId: job.id };
    if (phase?.checksPending?.revision === ticket.revision && !resumeWorker)
      return { type: 'verification', provider: 'local', ticketId: ticket.id, queueId: job.id };
    let assessmentOnly = false;
    if (verificationPhase(project, phase, ticket) && selected.provider !== 'manual' && !resumeWorker) {
      const history = store.where('runs', 'ticketId', ticket.id);
      const check = await currentVerification(project, ticket, phase, history);
      if (!check) return { type: 'verification', provider: 'local', ticketId: ticket.id, queueId: job.id };
      // The exact build has already passed. Assess the remaining criteria
      // without changing the tested files or reserving a second builder budget.
      const mission = missionFor(project.id);
      assessmentOnly = verificationAssessment(mission, ticket.id);
      if (
        dispatch &&
        project.autonomy === 'L4' &&
        mission?.status === 'running' &&
        mission.runId === job.missionId &&
        mission.ticketIds.includes(ticket.id)
      ) {
        // Reconstruct from the actual files and latest runs on dispatch, including after a restart.
        const completion = completionRecord(ticket, project, history, check);
        if (!completion.gaps.length && phase === ticket.phases.at(-1) && ticket.status === 'ready' && !job.manualPause)
          return { type: 'settle', provider: 'local', completion };
      }
    }
    return {
      type: 'execute',
      ticketId: ticket.id,
      provider: selected.provider ?? ticket.provider ?? 'manual',
      model: selected.model,
      effort: selected.effort,
      ...(assessmentOnly
        ? { accessMode: 'read-only' }
        : job.accessMode
          ? { accessMode: capabilities(selected.provider ?? ticket.provider).localFiles ? job.accessMode : 'read-only' }
          : { allowEdits: job.allowEdits && capabilities(selected.provider ?? ticket.provider).localFiles }),
      queueId: job.id
    };
  }
  function reconcileCompleted() {
    for (const job of list().filter(j => !terminalJobs.includes(j.status) && j.status !== 'running')) {
      let ticket;
      try {
        ticket = store.get('tickets', job.ticketId);
      } catch {
        continue;
      }
      const complete =
        ticket.status === 'done' ||
        (ticket.status === 'review' &&
          ticket.phases.every(p => p.status === 'completed') &&
          !ticket.questions.some(q => !q.answer) &&
          !reviewUnresolved(ticket) &&
          !liveWaiting(ticket));
      if (complete)
        save(job, {
          status: 'completed',
          reason:
            ticket.status === 'done'
              ? 'Ticket accepted. No queued work remains.'
              : 'All phases are complete. Final acceptance is yours.',
          approval: null,
          completedAt: now(),
          completion: { previousStatus: job.status, previousReason: job.reason }
        });
    }
  }
  function outsideMission(job, project) {
    const mission = missionFor(project.id);
    return (
      mission?.status === 'running' &&
      mission.ticketIds.includes(job.ticketId) &&
      ((mission.level === 'L4' && mission.scope !== outcomeScope(project)) ||
        (mission.level && project.autonomy !== mission.level) ||
        !missionBudgetAllows(
          mission,
          mission.goalRunId ? store.where('runs', 'projectId', project.id) : store.all('runs')
        ))
    );
  }
  async function pump() {
    if (pumping || closed) return;
    reconcileCompleted();
    if (preferences().paused) return;
    pumping = true;
    try {
      const tickets = new Map(store.all('tickets').map(ticket => [ticket.id, ticket]));
      const first = job =>
        tickets.get(job.ticketId)?.phases.some(p => p.checksPending?.checkpoint)
          ? -2
          : tickets.get(job.ticketId)?.phases.some(p => p.reviewPending?.recovered)
            ? -1
            : tickets.has(job.ticketId) && midGate(tickets.get(job.ticketId))
              ? 0
              : 1;
      // Tickets with unfinished work in their folder go first, so their checks run on their own change.
      const jobs = list();
      const runnable = jobs
        .filter(job => ['queued', 'blocked'].includes(job.status))
        .map((job, index) => ({ job, index }))
        .sort((a, b) => first(a.job) - first(b.job) || a.index - b.index)
        .map(item => item.job);
      const deferred = prioritizeGoalJobs(runnable, jobs, tickets, missionFor, first);
      for (let job of runnable) {
        if (closed || preferences().paused) break;
        if (deferred.has(job.id) || !canRun(job)) continue;
        const due = Date.parse(job.retryWorkerAt);
        if (due > Date.now()) {
          wakeAfter(job.id, due);
          continue;
        }
        let ticket, project;
        try {
          ticket = store.get('tickets', job.ticketId);
          project = store.get('projects', ticket.projectId);
        } catch {
          pause(job, 'The ticket or project is in Trash. Restore it and resume explicitly.');
          continue;
        }
        if (
          !job.appConnectorOnly &&
          job.appConnectorMission &&
          !missionBudgetAllows(job.appConnectorMission, store.all('runs'))
        ) {
          pause(
            job,
            'The original project mission time or token cap was reached. Review the budget before continuing.'
          );
          continue;
        }
        if (dispatchReady && !dispatchReady(project.id)) continue;
        const origin = missionFor(project.id);
        if (
          (project.goalProject || ticket.goalRunId) &&
          (!origin?.goalRunId ||
            origin.goalRunId !== ticket.goalRunId ||
            origin.status !== 'running' ||
            origin.runId !== job.missionId ||
            !origin.ticketIds.includes(ticket.id))
        ) {
          pause(job, 'The original goal mission is no longer active.', 'paused', 'external');
          continue;
        }
        if (job.missionId && (origin?.runId !== job.missionId || origin.ownerStopped)) {
          pause(
            { ...job, autopilotPaused: true },
            'Previous mission ended. Start a new mission or resume separately.',
            'paused',
            'external'
          );
          continue;
        }
        if (outsideMission(job, project)) {
          pause(job, 'Project mission limit or autonomy level changed. Review before continuing.');
          continue;
        }
        if (!planUnchanged(job, ticket, project)) {
          pause(job, planChangedReason);
          continue;
        }
        if (job.appConnectorOnly) {
          pause(job, 'Blocked on Peyton: waiting for the one requested native app check.', 'paused', 'external');
          continue;
        }
        if (
          ticket.liveConfirmation &&
          ['awaiting_confirmation', 'artifact_unavailable'].includes(ticket.liveConfirmation.status)
        ) {
          pause(
            job,
            `Waiting for your real ${livePlan(ticket.liveConfirmation).service} confirmation on the exact tested build.`
          );
          continue;
        }
        const holder = folderHolder(ticket, project, store.all('tickets'), store.all('projects'));
        if (holder) {
          const reason = `Waiting for ${holder.title} to finish Peyton's checks and review in the same project folder.`;
          if (job.status !== 'blocked' || job.reason !== reason || job.folderWait !== holder.id)
            save(job, { status: 'blocked', reason, folderWait: holder.id });
          continue;
        }
        const allTickets = store.all('tickets');
        if (queueBlockers(ticket, allTickets, project).length) {
          const reason = !dispatchBlockers(ticket, allTickets, project).length
            ? 'Waiting for a single verified starting copy or a checked combination of prerequisite tickets.'
            : autopilot(project)
              ? 'Waiting for prerequisite tickets to be verified by Peyton or accepted.'
              : 'Waiting for accepted prerequisite tickets.';
          if (job.status !== 'blocked' || job.folderWait || job.reason !== reason)
            save(job, { folderWait: null, status: 'blocked', reason });
          continue;
        }
        if (reviewUnresolved(ticket)) {
          pause(job, 'Peyton’s decision review needs approval before work can continue.');
          continue;
        }
        if (ticket.questions.some(question => !question.answer)) {
          pause(job, 'Answer the ticket’s questions, then resume explicitly.');
          continue;
        }
        if (connectorBlocksWork(project, ticket)) {
          pause(job, 'Blocked on Peyton: waiting for the approved app check.', 'paused', 'external');
          continue;
        }
        const phase = ticket.phases.find(p => p.status !== 'completed');
        if (!phase) {
          save(job, { status: 'completed', reason: 'All phases are complete. Final acceptance is yours.' });
          continue;
        }
        if (project.autonomy === 'L4' && ticket.condition === 'review_changes') {
          const held = heldVerification(ticket, store.where('runs', 'ticketId', ticket.id));
          if (held) {
            pause(job, routeMessage(held), 'paused', held.owner === 'You' ? 'owner' : 'external');
            continue;
          }
        }
        let input;
        try {
          if (
            ticket.goalRunId &&
            origin?.goalRunId &&
            !job.runIds.length &&
            jobs.filter(j => !terminalJobs.includes(j.status)).length < 100 &&
            insertRegression({
              store,
              mission: origin,
              project,
              ticket,
              job,
              enqueue,
              sign: updated => ({
                signature: planSignature(updated, project),
                continuationSignature: continuationSignature(updated, project)
              })
            })
          )
            break;
          if (phase.reviewPending && project.autonomy === 'L4' && job.missionId) {
            const mission = missionFor(project.id);
            const history = store.where('runs', 'ticketId', ticket.id);
            const pending = localReviewCheck(project, ticket, phase, job, mission, history);
            if (pending) {
              const current = await currentVerification(ticketView(project, ticket), ticket, phase, history);
              if (!current || current.id !== phase.reviewPending.checksRunId) {
                const reuse =
                  current?.postBuild?.buildRunId === pending.runId &&
                  current.phaseId === phase.id &&
                  !current.appConnector &&
                  !current.postBuild.checkpoint;
                if (
                  closed ||
                  preferences().paused ||
                  !canRun(job) ||
                  outsideMission(job, project) ||
                  JSON.stringify(job) !== JSON.stringify(store.get('queue', job.id)) ||
                  JSON.stringify(ticket) !== JSON.stringify(store.get('tickets', ticket.id)) ||
                  JSON.stringify(project) !== JSON.stringify(store.get('projects', project.id)) ||
                  JSON.stringify(mission) !== JSON.stringify(store.get('local_settings', mission.id))
                )
                  continue;
                if (reuse) {
                  phase.reviewPending = {
                    ...phase.reviewPending,
                    checksRunId: current.id,
                    checks: 'Current project checks passed on this edit.',
                    at: now()
                  };
                } else {
                  phase.checksPending = { ...pending, at: now() };
                  delete phase.reviewPending;
                }
                store.atomic(() => {
                  store.put('tickets', {
                    ...ticket,
                    condition: reuse ? 'review_pending' : 'checks_pending',
                    updatedAt: now()
                  });
                  save(job, {
                    approval: null,
                    reason: reuse
                      ? 'Reuse current checks for independent review.'
                      : 'Verify this build locally before independent review.'
                  });
                });
                kick();
                break;
              }
            }
          }
          input = await options(job, ticket, true);
        } catch (error) {
          if (isWorkBusy(error)) continue;
          const fresh = store.get('queue', job.id);
          if (!terminalJobs.includes(fresh.status)) pause(fresh, error.message, 'paused', 'failure');
          continue;
        }
        if (closed) return;
        if (input.type === 'execute' && (!ticket.requirements?.trim() || !ticket.acceptance?.trim())) {
          pause(job, 'Add requirements and acceptance criteria before running a ticket.');
          continue;
        }
        if (input.provider === 'manual') {
          pause(job, 'The next phase is manual. Complete it and resume explicitly.');
          continue;
        }
        try {
          const mission = missionFor(project.id);
          if (input.type === 'settle') {
            if (
              closed ||
              preferences().paused ||
              !canRun(job) ||
              mission?.status !== 'running' ||
              mission.runId !== job.missionId ||
              outsideMission(job, project) ||
              JSON.stringify(store.get('queue', job.id)) !== JSON.stringify(job) ||
              JSON.stringify(store.get('tickets', ticket.id)) !== JSON.stringify(ticket) ||
              JSON.stringify(store.get('projects', project.id)) !== JSON.stringify(project)
            )
              continue;
            const history = store.where('runs', 'ticketId', ticket.id);
            const record = input.completion;
            if (record.reviewRunId !== history.filter(r => r.type === 'review').at(-1)?.id) continue;
            store.atomic(() => {
              phase.status = 'completed';
              phase.evidence = 'Rechecked saved host evidence and independent review for this exact revision.';
              const updated = stampVerification(
                { ...ticket, status: 'review', condition: '', completion: record, updatedAt: now() },
                history
              );
              if (updated.verified?.reviewRunId !== record.reviewRunId)
                throw fail('Evidence changed during reconciliation.', 409);
              store.put('tickets', updated);
              save(job, {
                status: 'completed',
                reason: 'Verified by Peyton. Final acceptance is yours.',
                completedAt: now()
              });
            });
            kick();
            break;
          }
          const hold = dispatchHold(store, mission, project, ticket, phase, input);
          if (hold) {
            // Specific unit holds carry a repair receipt used by a later
            // preflight. They only occur on a single-ticket offline mission.
            if (hold === correctionHold || hold === unitBudgetHold) pause(job, hold, 'paused', 'failure');
            else pause({ ...job, budgetHeld: true, autopilotPaused: true }, hold, 'paused', 'external');
            continue;
          }
          if (meteredProviders.includes(input.provider)) {
            if (subscriptionOnly(mission, ticket.id)) {
              pause(job, 'This mission only uses subscription workers. Choose a subscription worker for this phase.');
              continue;
            }
            let estimate;
            try {
              estimate = await quote(input);
            } catch (error) {
              // No provider has started. A declined quote blocks this paid
              // assignment only. Keep unexpected service failures fatal.
              if (![400, 403, 409].includes(error.status)) throw error;
              const fresh = store.get('queue', job.id);
              if (
                fresh.updatedAt === job.updatedAt &&
                !terminalJobs.includes(fresh.status) &&
                fresh.status !== 'paused'
              )
                pause(fresh, error.message, 'paused', 'external');
              continue;
            }
            if (closed) return;
            if (
              !job.approval ||
              job.approval.phaseId !== phase.id ||
              job.approval.model !== estimate.model ||
              job.approval.signature !== job.signature
            ) {
              if (!queueApproval(store, job, ticket, project, input, estimate)) {
                pause(
                  job,
                  `Review and approve the next paid ${capabilities(input.provider).label} phase.`,
                  'awaiting_approval'
                );
                continue;
              }
            } else {
              input.approvePaid = true;
              input.approvedMaxUsd = job.approval.maxUsd;
              input.quoteKey = job.approval.quoteKey;
            }
          }
          // Re-read after asynchronous estimates: a pause/cancel may have arrived.
          job = store.get('queue', job.id);
          if (!['queued', 'blocked'].includes(job.status) || closed || preferences().paused || !canRun(job)) continue;
          if (!planUnchanged(job, store.get('tickets', ticket.id), store.get('projects', project.id))) {
            pause(job, planChangedReason);
            continue;
          }
          if (outsideMission(job, store.get('projects', project.id))) {
            pause(job, 'Project mission limit or autonomy level changed. Review before continuing.');
            continue;
          }
          const run = await startRun({ ...input, queueVersion: job.updatedAt });
          save(store.get('queue', job.id), {
            folderWait: null,
            autopilotPaused: false,
            waitingOn: null,
            status: 'running',
            reason: '',
            approval: null,
            ...(job.retryWorkerAt ? { retryWorkerAt: null } : {}),
            runIds: [...job.runIds, run.id],
            activeRunId: run.id
          });
          if (ticket.goalGraph || project.goalFamilyId) kick();
          break;
        } catch (error) {
          if (isWorkBusy(error)) continue;
          const fresh = store.get('queue', job.id);
          if (
            error.readinessInterrupted === true &&
            !closed &&
            ticket.objectiveId &&
            job.missionId &&
            !job.manualPause &&
            !job.pauseRequested &&
            ['queued', 'blocked'].includes(fresh.status) &&
            job.updatedAt === fresh.updatedAt &&
            !fresh.activeRunId &&
            (fresh.readinessRetries?.length ?? 0) < 2
          ) {
            const retries = fresh.readinessRetries ?? [];
            const due = Date.now() + (retries.length ? 60000 : 15000);
            const retryWorkerAt = new Date(due).toISOString();
            save(fresh, {
              status: 'queued',
              retryWorkerAt,
              readinessRetries: [...retries, { at: now(), retryWorkerAt }],
              reason: 'Peyton will reconnect before starting the next step. No work was repeated.'
            });
            wakeAfter(fresh.id, due);
            continue;
          }
          if (!terminalJobs.includes(fresh.status) && fresh.status !== 'paused')
            pause(fresh, error.message, 'paused', error.providerUnavailable ? 'external' : 'failure');
        }
      }
    } finally {
      pumping = false;
      if (repump) {
        repump = false;
        kick();
      }
    }
  }
  function kick() {
    if (scheduled || closed) return;
    // A worker can settle while another launch is awaiting preparation.
    // Keep that wakeup and start from fresh queue and reservation state.
    if (pumping) {
      repump = true;
      return;
    }
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      pump().catch(error => console.error('Queue:', error.message));
    });
  }
  // A settled phase remains in runIds. Clear the active reference on
  // continuation so restart cannot mistake queued work for an interruption.
  function onRunFinished(run) {
    if (!run.queueId) {
      kick();
      return;
    }
    const job = store.get('queue', run.queueId);
    if (job.status === 'cancelled') {
      kick();
      return;
    }
    const ticket = store.get('tickets', job.ticketId);
    const runPhase = ticket.phases.find(p => p.id === run.phaseId);
    if (job.autopilotPaused && job.pauseRequested && run.missionId && run.missionId === job.missionId) {
      pause(
        { ...job, pauseRequested: false },
        'Mission stopped. Review saved work before continuing.',
        'paused',
        'external'
      );
      kick();
      return;
    }
    if (job.appConnectorOnly && run.appConnector) {
      const updated = save(job, { appConnectorOnly: false });
      pause(
        updated,
        run.status === 'succeeded'
          ? 'The requested native app check finished. The stopped AI mission was not restarted.'
          : 'The requested native app check stopped. The AI mission remains stopped; inspect the saved result.'
      );
      return;
    }
    if (workerYielded(run) && !job.pauseRequested) {
      const project = store.get('projects', ticket.projectId);
      const mission = missionFor(project.id);
      if (
        mission?.status === 'running' &&
        mission.ticketIds.includes(ticket.id) &&
        !mission.trial &&
        !mission.recovery &&
        missionBudgetAllows(mission, store.all('runs')) &&
        planUnchanged(job, ticket, project)
      ) {
        const checkpoint = checkpointCandidate(store, project, ticket, job, run);
        if (checkpoint) {
          store.atomic(() => stageCheckpoint(store, ticket, job, checkpoint));
          kick();
          return;
        }
      }
    }
    if (run.status === 'failed' && run.report?.checks?.some(c => c.kind === 'inbox-content' && !c.passed)) {
      pause(job, run.report.checks.find(c => c.kind === 'inbox-content').error, 'paused', 'external');
      kick();
      return;
    }
    const again = { status: 'queued', activeRunId: null, reason: '', approval: null };
    // A read-only independent review can be repeated once for this checked
    // change. Re-enter normal dispatch so access, review and budget gates run again.
    if (
      run.type === 'review' &&
      run.status === 'failed' &&
      run.failureKind === 'temporary_connection' &&
      ticket.objectiveId &&
      ticket.revision === run.revision &&
      runPhase?.reviewPending?.checksRunId &&
      runPhase.reviewPending.checksRunId === run.reviewOf?.checksRunId &&
      job.reviewRetry?.checksRunId !== run.reviewOf.checksRunId &&
      !run.allowEdits &&
      !run.billing &&
      capabilities(run.provider).billing === 'subscription' &&
      job.status === 'running' &&
      job.activeRunId === run.id &&
      !job.manualPause &&
      !job.pauseRequested &&
      planUnchanged(job, ticket, store.get('projects', ticket.projectId))
    ) {
      save(job, {
        ...again,
        reviewRetry: { checksRunId: run.reviewOf.checksRunId, runId: run.id, at: now() },
        reason: 'Peyton will retry the interrupted independent review once.'
      });
      kick();
      return;
    }
    const schedule = (task, steps) => {
      store.atomic(() => {
        store.put('tickets', { ...task.ticket, updatedAt: now() });
        const goalReplans = [...steps.slice(0, -1), { ...steps.at(-1), ...task.changes }];
        if (job.pauseRequested || job.manualPause)
          pause({ ...job, activeRunId: null, goalReplans }, 'Checks finished. The next recovery step is paused.');
        else save(job, { ...again, goalReplans });
      });
    };
    const repair = () => {
      const plan = ticket.goalRunId ? goalRepairPlan(job, ticket, run, missionFor(ticket.projectId)) : {};
      const step = plan.goalReplans?.at(-1);
      const retry =
        step?.trigger === 'checks' &&
        run.postBuild.buildRunId === job.runIds.at(-2) &&
        browserRetry(ticket, run, step, store.get('runs', run.postBuild.buildRunId));
      if (retry) schedule(retry, plan.goalReplans);
      else save(job, { ...again, ...plan });
    };
    // Failed post-build checks go back to the worker with the failure output, normally twice per phase.
    if (run.postBuild && run.status === 'failed' && ticket.condition === 'checks_failed' && !job.pauseRequested) {
      if (ticket.objectiveId && run.report?.checks?.some(c => !c.passed && c.startupFailed === true)) {
        pause(
          job,
          'Peyton could not start a fresh test browser after three attempts. The app has not failed a customer test. The files are preserved.',
          'paused',
          'external'
        );
        kick();
        return;
      }
      if (run.report?.checks?.at(-1)?.kind === 'independent-qa' && run.missionId) {
        const project = store.get('projects', ticket.projectId);
        const mission = missionFor(ticket.projectId);
        const update = regressionPlan(store, project, ticket, job, mission);
        if (update && planUnchanged(job, ticket, project) && missionBudgetAllows(mission, store.all('runs'))) {
          store.atomic(() =>
            stageCheckpoint(store, ticket, job, { ...update, runId: update.regressionUpdate.buildId })
          );
          kick();
          return;
        }
      }
      if (
        (runPhase?.checkFailures ?? 0) <= maxCheckFixAttempts ||
        (run.missionId &&
          unitRepairProgress(store.where('runs', 'ticketId', ticket.id), run, missionFor(ticket.projectId)))
      )
        repair();
      else if (
        ticket.objectiveId &&
        ticket.objectiveJourney &&
        runPhase?.checkFailures === maxCheckFixAttempts + 1 &&
        !job.customerCorrection &&
        !job.manualPause &&
        job.activeRunId === run.id &&
        job.status === 'running' &&
        ticket.revision === run.revision &&
        store.get('projects', ticket.projectId).privateApp &&
        capabilities(ticket.provider).billing === 'subscription' &&
        customerProgress(
          store.get('local_settings', ticket.objectiveId),
          store.where('runs', 'ticketId', ticket.id),
          run
        )
      ) {
        save(job, {
          ...again,
          customerCorrection: { at: now(), checksRunId: run.id },
          reason: 'The previous customer test now passes. Peyton will make one correction for a newly exposed problem.'
        });
      } else pause(job, checkAttemptsHold(runPhase));
      kick();
      return;
    }
    if (
      run.type === 'review' &&
      run.verificationRoute &&
      !job.pauseRequested &&
      ticket.condition === 'review_changes'
    ) {
      pause(
        job,
        routeMessage(run.verificationRoute),
        'paused',
        run.verificationRoute.owner === 'You' ? 'owner' : 'external'
      );
      kick();
      return;
    }
    // Review feedback goes back to the worker the same way, at most twice per phase.
    if (
      run.type === 'review' &&
      run.review?.verdict === 'changes_requested' &&
      ticket.condition === 'review_changes' &&
      !job.pauseRequested
    ) {
      if (run.context?.project?.localWorkers && observationOnly(ticket, run.review)) {
        pause(job, observationReason, 'paused', 'external');
        kick();
        return;
      }
      // A checked split consumed a second repair turn within one review round.
      const extra = job.goalReplans?.some(
        step => step.checkpoint && step.phaseId === run.phaseId && step.revision === ticket.revision
      )
        ? 1
        : 0;
      if ((runPhase?.reviewFailures ?? 0) + extra <= maxCheckFixAttempts) repair();
      else
        pause(
          job,
          `The independent review requested changes ${runPhase.reviewFailures} times for ${runPhase.name}. Read its findings before resuming.`
        );
      kick();
      return;
    }
    const next = job.goalReplans?.length && advanceSubtask(job, ticket, run, missionFor(ticket.projectId));
    if (next) {
      schedule(next, job.goalReplans);
      kick();
      return;
    }
    if (
      run.type === 'verification' &&
      run.status === 'succeeded' &&
      (runPhase?.reviewPending?.checksRunId === run.id ||
        (run.unitProgress && !run.unitProgress.final && ticket.status === 'ready' && runPhase?.status === 'pending')) &&
      !job.pauseRequested
    ) {
      save(job, again);
      kick();
      return;
    }
    if (
      run.type === 'execute' &&
      run.status === 'succeeded' &&
      (runPhase?.checksPending?.runId === run.id || runPhase?.reviewPending?.buildRunId === run.id) &&
      !job.pauseRequested
    ) {
      save(job, { status: 'queued', activeRunId: null, reason: '', approval: null });
      kick();
      return;
    }
    if (workerYielded(run) && !job.pauseRequested && ticket.workCopy?.status === 'active') {
      const explorationHeld = run.error.startsWith(explorationReason);
      pause(
        { ...job, budgetHeld: !explorationHeld, explorationHeld, autopilotPaused: false },
        explorationHeld ? run.error : ticketBudgetReason + ' Inspect any partial edits before retrying.',
        'paused',
        'external'
      );
      kick();
      return;
    }
    if (run.recoveryOf && run.status === 'succeeded' && ticket.executionBlocker)
      pause(job, 'The blocker changed during verification. Review the current evidence before resuming.');
    else if (run.recoveryOf && run.status !== 'succeeded')
      pause(
        job,
        ['native_evidence', 'native_assertion'].includes(run.failureKind)
          ? 'Blocked on Peyton: ' + run.report.checks.find(c => !c.passed).error
          : 'Blocked on Peyton: app-owned verification failed. Inspect its saved report; unchanged checks will not retry automatically.',
        'paused',
        'failure'
      );
    else if (run.status !== 'succeeded')
      pause(
        job,
        `${run.status === 'cancelled' ? 'Run cancelled' : 'Run failed or interrupted'}. Inspect the output before resuming.`,
        'paused',
        'failure'
      );
    else if (run.result?.outcome === 'blocked')
      pause(
        job,
        'Blocked on Peyton: ' + run.result.blocker.reason + ' ' + run.result.blocker.nextAction,
        'paused',
        'external'
      );
    else if (
      liveWaiting(ticket) &&
      ticket.liveConfirmation.status !== 'awaiting_build' &&
      ticket.liveConfirmation.status !== 'failed'
    )
      pause(
        job,
        `Waiting for your real ${livePlan(ticket.liveConfirmation).service} confirmation on the exact tested build.`
      );
    else if (ticket.condition === 'workflow_loop')
      pause(job, ticket.loopGuard?.reason || 'Repeated blocker. Add new evidence before continuing.');
    else if (reviewUnresolved(ticket)) pause(job, 'Peyton’s decision review needs approval before work can continue.');
    else if (ticket.questions.some(question => !question.answer))
      pause(job, 'Answer the ticket’s questions, then resume explicitly.');
    else if (ticket.phases.every(phase => phase.status === 'completed'))
      save(job, { status: 'completed', reason: 'All phases are complete. Review and accept the deliverables.' });
    else if (job.pauseRequested || queueMode(store.get('projects', ticket.projectId), job.mode) === 'one')
      pause(
        job,
        run.type === 'verification' && ticket.phases.some(p => p.id === run.phaseId && p.status !== 'completed')
          ? 'Automated checks finished. One-phase mode is paused; resume for the assigned verifier to assess remaining acceptance using saved evidence.'
          : 'Phase finished. Review the output and resume when ready.'
      );
    else save(job, { status: 'queued', activeRunId: null, reason: '', approval: null });
    kick();
  }
  async function action(key, action, input = {}) {
    let job = store.get('queue', key);
    if (action === 'approve' && input.expectedUpdatedAt !== job.updatedAt)
      throw fail('Queue entry changed. Review approval again.', 409);
    if (terminalJobs.includes(job.status))
      throw fail('This queue entry has ended. Queue the ticket again if needed.', 409);
    if (action === 'cancel') {
      save(job, { status: 'cancelled', reason: 'Removed from queue by you.', approval: null });
      if (job.activeRunId) cancelRun(job.activeRunId);
    } else if (action === 'pause') {
      if (job.status === 'running')
        save(job, { pauseRequested: true, manualPause: true, reason: 'Will pause after the current phase.' });
      else pause(save(job, { manualPause: true }), 'Paused by you.');
    } else {
      if (job.status === 'running') throw fail('Wait for the current phase to finish.', 409);
      const ticket = store.get('tickets', job.ticketId),
        project = store.get('projects', ticket.projectId);
      job.signature = planSignature(ticket, project);
      job.continuationSignature = continuationSignature(ticket, project);
      // Explicit resume adopts the current plan; an old first-phase override must not survive edits.
      if (action === 'resume') {
        const phase = ticket.phases.find(p => p.status !== 'completed');
        job.firstPhaseId = phase?.id;
        job.first = assignment(phase?.assignment ?? { provider: ticket.provider });
      }
      if (action === 'approve') {
        const estimate = await quote(await options(job, ticket));
        if (
          input.quoteKey !== estimate.quoteKey ||
          !estimate.affordable ||
          input.approvePaid !== true ||
          typeof input.maxUsd !== 'number' ||
          input.maxUsd < estimate.reservationUsd
        )
          throw fail('Review the estimate, available budget, and approve this phase.');
        const fresh = store.get('queue', key);
        if (
          fresh.updatedAt !== job.updatedAt ||
          !planUnchanged(job, store.get('tickets', ticket.id), store.get('projects', project.id))
        )
          throw fail('The plan changed during approval. Review again.', 409);
        job.approval = {
          phaseId: ticket.phases.find(p => p.status !== 'completed').id,
          model: estimate.model,
          maxUsd: input.maxUsd,
          quoteKey: estimate.quoteKey,
          signature: job.signature,
          at: now()
        };
      } else if (action !== 'resume') throw fail('Unknown queue action.');
      save(job, {
        status: 'queued',
        reason: '',
        pauseRequested: false,
        manualPause: false,
        autopilotPaused: false,
        budgetHeld: false,
        explorationHeld: false,
        missionId: null,
        waitingOn: null,
        approval: action === 'approve' ? job.approval : null
      });
    }
    kick();
    return store.get('queue', key);
  }
  async function estimate(key) {
    const job = store.get('queue', key),
      ticket = store.get('tickets', job.ticketId);
    return { ...(await quote(await options(job, ticket))), expectedUpdatedAt: job.updatedAt };
  }
  function setPaused(paused) {
    if (typeof paused !== 'boolean') throw fail('Choose whether to pause dispatch.');
    store.put('local_settings', { id: 'queue', paused });
    kick();
    return preferences();
  }
  return {
    outsideMission,
    goalDemand,
    onPermissionAdded,
    restartAfterReview,
    reconcileCompleted,
    list,
    current,
    enqueue,
    continueAfterDecision,
    kick,
    onRunFinished,
    action,
    estimate,
    preferences,
    setPaused,
    close: () => {
      closed = true;
      for (const timer of wakeups.values()) clearTimeout(timer);
      wakeups.clear();
    }
  };
}

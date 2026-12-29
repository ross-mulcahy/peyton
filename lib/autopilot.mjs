import { reviewContinuation } from './goal-review-resume.mjs';
import { createGoalDelivery, goalBudgetKnown } from './goal-delivery.mjs';
import { inspectGoalRestart } from './goal-restart.mjs';
import {
  checkWorkingCopy,
  reviewWorkingCopy,
  previousCopy,
  validateCopy,
  verifyCopyRoute,
  prepareCandidate
} from './working-reconciliation.mjs';
import { reconcileHistory } from './historical-evidence.mjs';
import { evidencePlan, reconcileEvidence } from './evidence-reconciliation.mjs';
import { correctCandidate } from './verification-repair.mjs';
import { verifyBoundary, runScopedCheck } from './connector-boundary.mjs';
import { stageCheckpoint } from './checkpoint-review.mjs';
import { inboxCandidate, runMissionPair } from './authenticated-pair.mjs';
import { inboxPolicy } from './inbox-policy.mjs';
import { recover, recoveryPreview } from './blocker-recovery.mjs';
import { applySavedPreferences } from './decision-groups.mjs';
import { readinessPlan } from './integration-readiness.mjs';
import { heldTests } from './held-draft.mjs';
import { stageReplan } from './replanning.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { trialScope } from './evidence-mission.mjs';
import { missionReadiness, selectionScope } from './mission-readiness.mjs';
import { autonomyLevel, changedFiles, verifiedForDependents } from './autonomy.mjs';
import { observationOnly, observationReason } from './code-review.mjs';
import {
  planSignature,
  continuationSignature,
  folderHolder,
  queueBlockers,
  midGate,
  planChangedReason,
  planUnchanged
} from './queue.mjs';
import { id, now, fail } from './store.mjs';
import { containedFailure } from './failure-scope.mjs';
import {
  carryBudget,
  missionTokens,
  usageBreakdown,
  missionBudgetAllows,
  outcomeScope,
  runTokens,
  ticketSpend
} from './mission-budget.mjs';

import {
  missingReview,
  queueReview,
  createOutcomeChecks,
  failureRecord,
  resolvedFailure,
  repairableTicket,
  queueRepair
} from './outcome-autopilot.mjs';
import { eligible } from './integration.mjs';
import { candidateMembers } from './verified-candidate.mjs';
import { blockers } from './planning.mjs';
// L3 · Project autopilot. Once the owner has agreed the tickets (imported a
// scoping run, or pressed Start), Peyton queues every open ticket in
// dependency order and lets the ordinary queue run them. Verified tickets
// unblock their dependants (L2 rules). A ticket that needs the owner, or waits
// on something outside Peyton, is skipped and listed in the project banner
// while independent tickets keep running; it is never approved for the owner.
// Peyton pauses the whole project, and says why, when nothing else can run, a
// shared/unknown run fails, or a time or token cap is reached. When nothing is left to run it writes a report for the owner's
// batch review. Every queue gate still applies; autopilot only adds Start
// clicks and stops.
//
// Autopilot state lives in local_settings, not on the project record, so that
// starting or stopping it does not change the project's plan signature.

const continuousEntry = (job, ticket, project) =>
  job?.mode === 'continue' &&
  !job.manualPause &&
  !job.pauseRequested &&
  !job.appConnectorOnly &&
  job.waitingOn !== 'failure' &&
  planUnchanged(job, ticket, project);

export const autopilotDefaults = { maxMinutes: 240, maxTokens: 30_000_000 };
const terminalJobs = ['completed', 'cancelled'];
const stateKey = projectId => `autopilot:${projectId}`;

export { runTokens } from './mission-budget.mjs';

// Prerequisites first; ties keep the project's ticket order.
export function dependencyOrder(tickets) {
  const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
  const ordered = [],
    seen = new Set();
  const visit = ticket => {
    if (seen.has(ticket.id)) return;
    seen.add(ticket.id);
    for (const key of ticket.dependencies ?? []) if (byId.has(key)) visit(byId.get(key));
    ordered.push(ticket);
  };
  for (const ticket of tickets) visit(ticket);
  return ordered;
}

/** @param {{ store: any, queue: any, notify: Function, app?: any, clock?: () => number }} options */
export function createAutopilot({ store, queue, notify, app, clock = Date.now }) {
  const goalDelivery = app && createGoalDelivery(app);
  // Only missions already present when this host acquired the workspace lock
  // require recovery. A newly imported plan follows the ordinary launch path.
  const restarting = new Map();
  if (app)
    for (const state of store.all('local_settings')) {
      if (state.id.startsWith('autopilot:') && state.goalRunId && state.status === 'running')
        restarting.set(state.projectId, state.runId);
      // Site creation is not idempotent. A crash may have lost the receipt.
      if (
        state.id.startsWith('autopilot:') &&
        state.goalRunId &&
        state.status === 'finished' &&
        state.cloud?.status === 'publishing'
      )
        store.put('local_settings', {
          ...state,
          cloud: {
            ...state.cloud,
            status: 'blocked',
            reason: 'Publication interrupted. A site may already be public. Check Spacefast before retrying.'
          },
          updatedAt: now()
        });
    }
  const recovering = new Map();
  let scheduled = false,
    closed = false;
  const read = projectId => {
    try {
      return store.get('local_settings', stateKey(projectId));
    } catch {
      return null;
    }
  };
  const write = (projectId, patch) =>
    store.put('local_settings', {
      ...(read(projectId) ?? { id: stateKey(projectId), projectId }),
      ...patch,
      updatedAt: now()
    });
  const projectTickets = projectId => store.where('tickets', 'projectId', projectId);
  const latestJob = ticketId =>
    queue
      .list()
      .filter(job => job.ticketId === ticketId)
      .at(-1);

  const outcome = app && createOutcomeChecks(app, read, write, kick, clock);
  function start(projectId, limits = {}) {
    return store.atomic(() => begin(projectId, limits));
  }
  function begin(projectId, limits = {}) {
    const project = store.get('projects', projectId);
    const level = autonomyLevel(project);
    if (!['L3', 'L4'].includes(level)) throw fail('Set this project to L3 or L4 first.', 409);
    if (level === 'L4' && (queue.preferences().paused || app?.hasActive()))
      throw fail('Start when dispatch is idle and unpaused.', 409);
    if (read(projectId)?.status === 'running') throw fail('Project autopilot is already running.', 409);
    const maxMinutes = Number(limits.maxMinutes ?? autopilotDefaults.maxMinutes),
      maxTokens = Number(limits.maxTokens ?? autopilotDefaults.maxTokens);
    if (!Number.isFinite(maxMinutes) || maxMinutes < 1 || maxMinutes > 24 * 60)
      throw fail('Choose a time cap between 1 minute and 24 hours.');
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1000) throw fail('Choose a token cap of at least 1,000.');
    const ticketTokens = Number(limits.ticketTokens ?? 250000);
    if (level === 'L4' && (!Number.isSafeInteger(ticketTokens) || ticketTokens < 1000))
      throw fail('Choose at least 1,000 tokens per ticket.');
    let recovery = null;
    if (limits.recoveryKey !== undefined) {
      recovery = recoveryPreview(app, project)[0];
      if (
        !recovery ||
        recovery.key !== limits.recoveryKey ||
        !limits.plan ||
        limits.selection ||
        limits.heldDraft ||
        limits.localRepair ||
        limits.modelRepair ||
        limits.evidenceTicketId ||
        limits.reviewBuild ||
        app.maintenance ||
        app.closing ||
        store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running') ||
        queue.list().some(j => j.status === 'queued' || j.status === 'running')
      )
        throw fail('Review the current highest-impact blocker and start recovery on its own when idle.', 409);
    }
    const selected = selectionScope(app, project, limits);
    if (
      limits.offlineRecovery &&
      (level !== 'L4' ||
        selected?.size !== 1 ||
        project.isolation !== 'ticket' ||
        !project.integration ||
        !project.testProfile?.enabled ||
        project.testProfile.browser?.url ||
        limits.localWorkers !== true ||
        limits.subscriptionOnly !== true ||
        limits.continueFrom ||
        limits.recoveryKey ||
        limits.trial ||
        limits.evidenceTicketId ||
        limits.heldDraft ||
        limits.localRepair ||
        limits.modelRepair)
    )
      throw fail('Select one isolated ticket with local checks, subscription workers and a fresh budget.', 409);
    if (
      (limits.modelRepair || limits.localRepair || limits.heldDraft) &&
      (!selected || selected.size < 2 || selected.size > 20 || project.isolation !== 'ticket')
    )
      throw fail('Choose 2–20 isolated tickets for conflict repair.', 409);
    const trial = trialScope(app, project, limits);
    const preview = level === 'L4' && app ? missionReadiness(app, project, selected) : null;
    if (preview && limits.plan && JSON.stringify(preview.plan) !== JSON.stringify(limits.plan))
      throw fail('The plan changed. Review it before starting.', 409);
    const readiness = preview?.rows ?? [];
    const investigation = readiness.find(row => row.investigation && selected?.has(row.ticketId))?.investigation;
    if (
      investigation &&
      (!limits.offlineRecovery || !limits.plan || limits.reviewCopy || Math.min(maxTokens, ticketTokens) < 96000)
    )
      throw fail('Select one local implementation with at least 96,000 tokens including review.', 409);
    if (
      limits.offlineRecovery &&
      !readiness.some(
        row =>
          selected.has(row.ticketId) &&
          ((row.status === 'ready' && !row.checkpoint) ||
            row.investigation ||
            row.reconciliation?.kind === 'historical' ||
            (row.reviewOnly &&
              candidateMembers(app, project, store.get('tickets', row.ticketId), projectTickets(projectId)).length))
      )
    )
      throw fail('Choose a ready ticket or a verified candidate with reviewed prerequisites for offline testing.', 409);
    const open = dependencyOrder(projectTickets(projectId)).filter(
      ticket =>
        (!recovery || ticket.id === recovery.ticketId) &&
        (!selected || selected.has(ticket.id)) &&
        (!trial || trial.ticketId === ticket.id) &&
        ticket.status !== 'done' &&
        (ticket.phases.some(phase => phase.status !== 'completed') || (level === 'L4' && ticket.status === 'review'))
    );
    if (!open.length) throw fail('This project has no open tickets to run.', 409);
    // A user pause survives background and project-wide missions. Only a
    // selected, versioned resume can settle it, without dispatching a worker.
    const proposed = readiness.filter(
      r => r.reconciliation && (selected ? selected.has(r.ticketId) : !r.reconciliation.manual)
    );
    if (
      selected &&
      proposed.some(r => r.reconciliation.kind === 'historical') &&
      (selected.size !== 1 || !limits.offlineRecovery || !limits.plan || limits.reviewCopy)
    )
      throw fail('Select one ticket for a local evidence check.', 409);
    const reconciliation =
      !trial &&
      !recovery &&
      !limits.continueFrom &&
      !limits.heldDraft &&
      !limits.localRepair &&
      !limits.modelRepair &&
      proposed.length === 1 &&
      (selected
        ? selected.size === 1
        : readiness.every(r => r.reconciliation || !['ready', 'recovery'].includes(r.status)))
        ? proposed[0].reconciliation
        : null;
    const correction = reconciliation && proposed[0]?.correction;
    if (
      correction &&
      (!selected ||
        !limits.plan ||
        !limits.offlineRecovery ||
        limits.reviewCopy ||
        Math.min(maxTokens, ticketTokens) < (correction.resume?.verifyOnly ? 48000 : 96000))
    )
      throw fail(
        correction.resume?.verifyOnly
          ? 'Select this ticket alone with local testing and at least 48,000 tokens for independent review.'
          : 'Select this ticket alone with local testing and at least 96,000 tokens for correction and independent review.',
        409
      );
    const testingVersion = reconciliation && proposed[0]?.testingVersion;
    if (testingVersion && (!selected || !limits.plan || limits.offlineRecovery))
      throw fail(
        'This check needs one selected ticket and a signed-in mission. Local-only mode never uses saved access.',
        409
      );
    if (
      limits.reviewCopy &&
      (proposed[0]?.verificationOnly || !reconciliation || !limits.offlineRecovery || !selected || !limits.plan)
    )
      throw fail('Select one reconciliation for local testing and independent review.', 409);
    if (
      reconciliation &&
      (app.maintenance ||
        app.closing ||
        queue.list().some(j => j.status === 'queued' || j.status === 'running') ||
        store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running'))
    )
      throw fail('Start reconciliation when dispatch is idle.', 409);
    const resolvedDecisions = [],
      ticketIds = [],
      replans = [],
      repairs = [],
      preflightHolds = [];
    const prior = read(projectId);
    let held;
    if (limits.reviewBuild && (!limits.heldDraft || !readinessPlan(project)))
      throw fail('Select a held draft and configure one local build script and native app for offline review.', 409);
    if (limits.heldDraft) {
      const repair = prior?.conflictRepair;
      if (
        level !== 'L4' ||
        trial ||
        !repair?.draft ||
        repair.draft !== limits.heldDraft ||
        !repair.fingerprint ||
        !prior.scoped ||
        prior.ticketIds.length !== selected.size ||
        open.length !== selected.size ||
        !prior.ticketIds.every(id => selected.has(id)) ||
        !heldTests(project, prior.ticketIds) ||
        open.some(t => {
          const row = readiness.find(r => r.ticketId === t.id);
          return !(row?.ownerOnly || row?.preflightOnly) || row.replan?.key || queue.current(t.id)?.manualPause;
        })
      )
        throw fail('Select the same held tickets and enable supported offline tests for the previous draft.', 409);
      held = {
        draft: repair.draft,
        fingerprint: repair.fingerprint,
        runId: repair.draftRunId || prior.runId,
        ...(limits.reviewBuild ? { reviewBuild: true } : {})
      };
    }
    const history = prior?.history?.slice(-19) ?? [];
    if (prior?.runId) {
      const endedAt = prior.finishedAt || prior.stoppedAt || prior.updatedAt;
      const runs = store
        .all('runs')
        .filter(
          r =>
            prior.ticketIds.includes(r.ticketId) &&
            r.startedAt >= prior.startedAt &&
            (r.startedAt <= endedAt || (r.type === 'guidance' && r.missionId === prior.runId))
        );
      history.push({
        runId: prior.runId,
        startedAt: prior.startedAt,
        endedAt,
        level: prior.level,
        status: prior.status,
        reason: (prior.stopReason || '').slice(0, 600),
        ticketIds: prior.ticketIds,
        limits: prior.limits,
        replans: prior.replans?.length ?? 0,
        repairs: prior.repairs?.length ?? 0,
        runs: runs.length,
        tokens: runs.reduce((n, r) => n + runTokens(r), prior.conflictRepair?.tokens ?? 0),
        verified: prior.report?.tickets?.filter(t => t.verified).length
      });
    }
    for (const ticket of open) {
      if (reconciliation) {
        if (ticket.id === reconciliation.ticketId) ticketIds.push(ticket.id);
        continue;
      }
      if (ticket.status === 'review' && ticket.phases.every(p => p.status === 'completed')) {
        ticketIds.push(ticket.id);
        continue;
      }
      const job = queue.current(ticket.id);
      if (trial || recovery) {
        ticketIds.push(ticket.id);
        continue;
      }
      const row = readiness.find(r => r.ticketId === ticket.id);
      if (investigation && row?.investigation) {
        if (investigation.evidenceResume)
          stageCheckpoint(store, ticket, job, {
            runId: investigation.evidenceResume.parentId,
            phaseId: investigation.phaseId,
            sha: investigation.sha
          });
        else if (investigation.regressionUpdate)
          stageCheckpoint(store, ticket, job, { ...investigation, runId: investigation.regressionUpdate.buildId });
        else queue.action(job.id, 'resume').catch(() => {});
        ticketIds.push(ticket.id);
        continue;
      }
      if (row?.reconciliation) {
        preflightHolds.push({
          ticketId: ticket.id,
          title: ticket.title,
          on: 'technical',
          reason: 'Select this copy on its own for reconciliation.'
        });
        ticketIds.push(ticket.id);
        continue;
      }
      if (
        row?.checkpoint &&
        !held &&
        !selected &&
        limits.localWorkers === true &&
        !limits.localRepair &&
        !limits.modelRepair
      ) {
        stageCheckpoint(store, ticket, job, row.checkpoint);
        ticketIds.push(ticket.id);
        continue;
      }
      if (row?.checkpoint) {
        ticketIds.push(ticket.id);
        continue;
      }
      // A prior mission may have stopped mid-retry before this distinction
      // existed. Preserve the hold and expose the reason on a new local start.
      if (
        level === 'L4' &&
        !selected &&
        limits.localWorkers === true &&
        job?.status === 'paused' &&
        !job.manualPause &&
        job.waitingOn !== 'failure' &&
        !ticket.executionBlocker &&
        !ticket.liveConfirmation &&
        !ticket.questions.some(q => !q.answer) &&
        !reviewUnresolved(ticket)
      ) {
        const last = store
          .where('runs', 'ticketId', ticket.id)
          .findLast(
            r => r.revision === ticket.revision && (r.type === 'review' || (r.type === 'execute' && changedFiles(r)))
          );
        if (last?.type === 'review' && last.status === 'succeeded' && observationOnly(ticket, last.review)) {
          preflightHolds.push({ ticketId: ticket.id, title: ticket.title, on: 'external', reason: observationReason });
          ticketIds.push(ticket.id);
          continue;
        }
      }
      if (row?.ownerOnly) {
        if (
          project.isolation === 'ticket' &&
          !held &&
          !limits.localRepair &&
          !limits.modelRepair &&
          job?.accessMode === 'inherit'
        ) {
          const answers = applySavedPreferences(ticket, row.decisions);
          if (answers.length) {
            store.put('tickets', ticket);
            resolvedDecisions.push({ ticketId: ticket.id, answers });
          }
        }
        ticketIds.push(ticket.id);
        continue;
      }
      if (selected && row?.replan?.key) {
        repairs.push(stageReplan(store, project, ticket, job, row.replan));
        replans.push(row.replan);
        ticketIds.push(ticket.id);
        continue;
      }
      if (row?.preflightOnly) {
        if (row.replan) replans.push(row.replan);
        const recordings = limits.reviewedClips?.get(ticket.id);
        preflightHolds.push(
          recordings
            ? {
                ticketId: ticket.id,
                title: ticket.title,
                on: 'owner',
                recordings,
                reason: 'Review the recorded desktop interactions. Approval and live access remain separate.'
              }
            : {
                ticketId: ticket.id,
                title: ticket.title,
                on: 'technical',
                reason: row.recordings?.length
                  ? 'Saved recordings could not be validated. Check the current builds and recordings.'
                  : row.reason
              }
        );
        ticketIds.push(ticket.id);
        continue;
      }
      if (row?.status === 'recovery') {
        if (row.scopeRetry)
          store.put('tickets', { ...ticket, scopeRetryOf: ticket.executionBlocker.runId, updatedAt: now() });
        const entry = job ?? queue.enqueue({ ticketId: ticket.id, mode: 'continue', accessMode: 'inherit' });
        store.put('queue', {
          ...entry,
          manualPause: false,
          pauseRequested: false,
          status: 'paused',
          reason: 'Blocked on Peyton: ' + row.reason,
          waitingOn: 'external',
          approval: null,
          signature: planSignature(ticket, project),
          continuationSignature: continuationSignature(ticket, project),
          autopilotPaused: false,
          updatedAt: now()
        });
        ticketIds.push(ticket.id);
        continue;
      }
      if (row?.status === 'held' && !job) {
        const entry = queue.enqueue({ ticketId: ticket.id, mode: 'continue', accessMode: 'inherit' });
        store.put('queue', { ...entry, status: 'paused', reason: row.reason, waitingOn: 'external', updatedAt: now() });
      }
      // Starting autopilot is the owner's go-ahead on the current plan, so entries that were paused only
      // because the plan or project settings changed resume too.
      if (row?.status === 'held' || (row?.status === 'owner' && job?.status === 'awaiting_approval')) {
        ticketIds.push(ticket.id);
        continue;
      }
      if (
        job &&
        !job.manualPause &&
        ['paused', 'awaiting_approval'].includes(job.status) &&
        (job.autopilotPaused || (job.status === 'paused' && job.reason === planChangedReason))
      )
        queue.action(job.id, 'resume').catch(() => {});
      else if (!job) queue.enqueue({ ticketId: ticket.id, mode: 'continue', accessMode: 'inherit' });
      ticketIds.push(ticket.id);
    }
    const policy =
      app &&
      !reconciliation &&
      !limits.offlineRecovery &&
      level === 'L4' &&
      !trial &&
      !held &&
      !recovery &&
      !limits.localRepair &&
      !limits.modelRepair
        ? inboxPolicy(project, store.all('local_settings'))
        : null;
    let budget;
    try {
      budget = carryBudget(prior, limits.continueFrom, project, ticketIds, store.all('runs'), limits, clock());
    } catch (error) {
      throw fail(error.message, 409);
    }
    const state = write(projectId, {
      budget,
      goalRunId: null,
      restart: null,
      reviewContinuation: null,
      delivery: null,
      packaging: false,
      // write() merges the previous mission. Never inherit a checkpoint from it.
      investigation: investigation ?? null,
      reconciliation,
      evidence: reconciliation && proposed[0]?.evidence,
      reviewCopy: !!limits.reviewCopy,
      offlineRecovery: !!limits.offlineRecovery || (!!reconciliation && !testingVersion),
      testingVersion: testingVersion || null,
      correction: correction || null,
      buildInbox: policy?.runtime ?? null,
      inboxPolicy: policy?.enabled ? policy.version : null,
      inboxChecks: [],
      checkingInbox: null,
      runId: id(),
      history,
      resolvedDecisions,
      overlap: limits.overlap ?? null,
      conflictRepair:
        limits.modelRepair || limits.localRepair || held
          ? { status: 'requested', localOnly: !limits.modelRepair, ...(held ? { held } : {}) }
          : null,
      preflightHolds,
      heldOnly: Boolean(held),
      recovery,
      investigations: [],
      pendingInvestigations:
        !recovery && !trial && !held && !limits.localRepair && !limits.modelRepair
          ? (preview?.investigations ?? [])
              .filter(plan => preflightHolds.some(h => h.ticketId === plan.ticketId) && plan.automated)
              .slice(0, 8)
          : [],
      checkingBlocker: null,
      trial,
      scoped: Boolean(selected || recovery || reconciliation),
      level,
      scope: level === 'L4' ? outcomeScope(project) : null,
      repairs,
      replans,
      reviewRoutes: [],
      checks: [],
      recoveries: [],
      failure: null,
      stopKind: null,
      ownerStopped: false,
      stoppedAt: null,
      finishedAt: null,
      status: 'running',
      startedAt: new Date(clock()).toISOString(),
      limits: budget
        ? prior.limits
        : {
            maxMinutes,
            maxTokens,
            ...(level === 'L4' ? { ticketTokens: Math.min(ticketTokens, maxTokens) } : {}),
            ...(limits.localWorkers === true ? { localWorkers: true } : {}),
            ...(limits.subscriptionOnly === true ? { subscriptionOnly: true } : {})
          },
      ticketIds,
      stopReason: '',
      waiting: [],
      report: null
    });
    if (!trial && !recovery && !held && !reconciliation)
      for (const ticketId of ticketIds) {
        const job = queue.current(ticketId);
        if (job && !job.manualPause && !job.appConnectorOnly) store.put('queue', { ...job, missionId: state.runId });
      }
    if (reconciliation) launchReconciliation(project, state);
    else if (recovery) launchRecovery(project, state);
    else if (state.inboxPolicy) startInbox(state, project, open);
    kick();
    return state;
  }

  // The host owns the controller and receipts. A persisted running marker
  // without a live controller is an interruption, never permission to replay.
  // The host runs this check exclusively, before dispatch or when a new
  // registered ticket reaches review. Keep it independent of the worker queue.
  function startInbox(state, project, tickets) {
    if (
      !state.inboxPolicy ||
      app.hasActive() ||
      app.maintenance ||
      app.closing ||
      app.reviewPumping ||
      queue.preferences().paused
    )
      return false;
    const ticket = inboxCandidate(app, state, project, tickets);
    if (!ticket) return false;
    const controller = new AbortController();
    const remaining =
      Date.parse(state.budget?.startedAt ?? state.startedAt) + state.limits.maxMinutes * 60000 - clock();
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining));
    const reserved = write(project.id, { checkingInbox: ticket.id });
    app.active.set(state.runId, controller);
    const promise = Promise.resolve()
      .then(() => runMissionPair(app, project, ticket, reserved, controller.signal))
      .catch(() => ({ passed: false, status: 'interrupted', at: now(), builds: [] }))
      .then(result => {
        const fresh = read(project.id);
        if (fresh?.runId !== state.runId || fresh.status !== 'running') return;
        write(project.id, {
          checkingInbox: null,
          inboxChecks: [...fresh.inboxChecks, { ticketId: ticket.id, ...result }]
        });
      })
      .finally(() => {
        clearTimeout(timer);
        app.active.delete(state.runId);
        recovering.delete(state.runId);
        check(project.id);
        kick();
        queue.kick();
      });
    recovering.set(state.runId, { controller, promise });
    return true;
  }

  function launchReconciliation(project, state) {
    const plan = state.reconciliation,
      controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(state.correction ? 20 : 10, state.limits.maxMinutes) * 60000
    );
    const queueVersion = queue.current(plan.ticketId)?.updatedAt;
    const live = () => {
      const s = read(project.id);
      return s?.runId === state.runId && s.status === 'running';
    };
    const current = () => {
      controller.signal.throwIfAborted();
      if (
        !live() ||
        closed ||
        app.closing ||
        queue.preferences().paused ||
        !missionBudgetAllows(state, store.all('runs'), clock()) ||
        JSON.stringify(store.get('projects', project.id)) !== JSON.stringify(project) ||
        queue.current(plan.ticketId)?.updatedAt !== queueVersion ||
        JSON.stringify(missionReadiness(app, project).rows.find(r => r.ticketId === plan.ticketId)?.reconciliation) !==
          JSON.stringify(plan)
      )
        throw fail('The working copy, mission or queue changed. Check current evidence.', 409);
    };
    app.active.set(state.runId, controller);
    const promise = Promise.resolve()
      .then(async () => {
        current();
        const job = queue.current(plan.ticketId);
        const finish = (receipt, impact = null) => {
          store.put('queue', {
            ...job,
            ...(impact
              ? {
                  status: 'completed',
                  manualPause: false,
                  autopilotPaused: false,
                  budgetHeld: false,
                  waitingOn: null,
                  activeRunId: null
                }
              : {}),
            reason: receipt.message,
            updatedAt: now()
          });
          write(project.id, {
            status: 'finished',
            finishedAt: now(),
            report: report(state),
            checks: [
              {
                ticketId: plan.ticketId,
                ...(impact ? { impact } : {}),
                ticketIds: receipt.ticketIds,
                candidate: plan.kind !== 'historical',
                status: receipt.verificationRoute ? 'held' : 'passed',
                ...(receipt.verificationRoute ? { verificationRoute: receipt.verificationRoute } : {}),
                message: receipt.message
              }
            ]
          });
        };
        if (plan.kind === 'historical') return reconcileHistory(app, project, plan, current, finish);
        let receipt = previousCopy(store, plan);
        if (receipt) await validateCopy(app, receipt);
        else receipt = await checkWorkingCopy(app, project, plan, controller.signal, current);
        current();
        if (state.reviewCopy) receipt = await reviewWorkingCopy(app, project, state, receipt, controller, current);
        current();
        receipt = await verifyCopyRoute(app, project, receipt, current);
        current();
        if (state.correction) {
          receipt = await correctCandidate(app, project, state, receipt, controller, current);
        } else if (state.testingVersion) {
          receipt = await runScopedCheck(app, project, receipt, state, controller.signal, current);
        } else if (!state.evidence) {
          receipt = await prepareCandidate(app, project, receipt, controller.signal, current);
          current();
          receipt = await verifyBoundary(app, project, receipt, controller.signal, current);
        }
        current();
        const evidence = evidencePlan(store, project, store.get('tickets', plan.ticketId), receipt);
        if (state.evidence && evidence?.key !== state.evidence.key)
          throw fail('Saved evidence changed. Review the current ticket.', 409);
        if (evidence) await reconcileEvidence(app, project, receipt, evidence, current, finish);
        else store.atomic(() => finish(receipt));
      })
      .catch(error => {
        if (live())
          stop(
            project.id,
            controller.signal.aborted
              ? 'Reconciliation limit reached. Check the saved evidence.'
              : error.status === 409
                ? error.message
                : 'Could not finish working-copy reconciliation. Original copies preserved.'
          );
      })
      .finally(() => {
        clearTimeout(timer);
        app.active.delete(state.runId);
        recovering.delete(state.runId);
        queue.kick();
        kick();
      });
    recovering.set(state.runId, { controller, promise });
  }

  function launchRecovery(project, state, automatic = false) {
    const controller = new AbortController();
    const remaining =
      Date.parse(state.budget?.startedAt ?? state.startedAt) + state.limits.maxMinutes * 60000 - clock();
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining));
    app.active.set(state.runId, controller);
    const promise = Promise.resolve()
      .then(() => recover(app, project, state, controller.signal))
      .then(result => {
        const fresh = read(project.id);
        if (fresh?.runId !== state.runId || fresh.status !== 'running') return;
        if (automatic) {
          const job = queue.current(result.ticketId);
          const ticket = store.get('tickets', result.ticketId);
          const resume =
            result.resolved &&
            !result.human &&
            job &&
            planUnchanged(job, ticket, project) &&
            job.status === 'paused' &&
            !job.manualPause;
          const preflightHolds = fresh.preflightHolds.flatMap(h =>
            h.ticketId !== result.ticketId
              ? [h]
              : resume || result.phaseCompleted
                ? []
                : [{ ...h, on: result.resolved && result.human ? 'owner' : 'technical', reason: result.reason }]
          );
          store.atomic(() => {
            write(project.id, {
              checkingBlocker: null,
              preflightHolds,
              investigations: [...fresh.investigations, result]
            });
            if (resume)
              store.put('queue', {
                ...job,
                waitingOn: null,
                reason: '',
                status: 'queued',
                activeRunId: null,
                approval: null,
                updatedAt: now()
              });
          });
          return;
        }
        write(project.id, {
          status: result.resolved ? 'finished' : 'stopped',
          recovery: result,
          stopReason: result.reason,
          stopKind: result.resolved ? null : 'recovery',
          ...(result.resolved ? { finishedAt: now() } : { stoppedAt: now() }),
          waiting:
            result.resolved && !result.human
              ? []
              : [
                  {
                    title: result.title,
                    ticketId: result.ticketId,
                    on: result.resolved && result.human ? 'owner' : 'technical',
                    reason: result.reason
                  }
                ],
          report: report(state)
        });
        notify({
          key: 'recovery:' + state.runId,
          workspace: project.workspace,
          ticketId: result.ticketId,
          kind: result.resolved ? 'complete' : 'attention',
          title: 'Local blocker investigation',
          message: result.reason
        });
      })
      .catch(() => {
        const fresh = read(project.id);
        if (fresh?.status === 'running' && fresh.runId === state.runId)
          stop(project.id, 'Recovery interrupted or evidence changed. No automatic retry.');
      })
      .finally(() => {
        clearTimeout(timer);
        app.active.delete(state.runId);
        recovering.delete(state.runId);
        kick();
        queue.kick();
      });
    recovering.set(state.runId, { controller, promise });
  }

  // Pause every other open queue entry of the project, so nothing moves on
  // without the owner. Entries paused here resume together on the next Start.
  function haltProject(state) {
    if (state.recovery) return;
    if (state.trial || state.heldOnly) return;
    for (const ticketId of state.ticketIds) {
      const job = queue.current(ticketId);
      if (!job || !['queued', 'blocked', 'running'].includes(job.status)) continue;
      store.put('queue', {
        ...job,
        ...(job.status === 'running'
          ? { pauseRequested: true, reason: 'Project autopilot stopped. Will pause after the current phase.' }
          : { status: 'paused', reason: 'Project autopilot stopped. Start it again to continue.', approval: null }),
        autopilotPaused: true,
        updatedAt: now()
      });
    }
  }
  // An owner can withdraw continuation while a mission is already stopped.
  function disarm(projectId) {
    const state = read(projectId);
    if (state?.status !== 'stopped' || !['waiting', 'failed'].includes(state.stopKind))
      throw fail('Auto-resume is not armed.', 409);
    return write(projectId, {
      stopKind: 'stopped',
      failure: null,
      stopReason: state.stopReason || 'Stopped by you.',
      stoppedAt: state.stoppedAt || now()
    });
  }
  function stop(projectId, reason = 'Stopped by you.', kind = 'stopped') {
    const state = read(projectId);
    if (state?.status !== 'running') throw fail('Project autopilot is not running.', 409);
    const stopped = store.atomic(() => {
      haltProject(state);
      return write(projectId, {
        report: report(state),
        checks: (state.checks ?? []).map(c => (c.status === 'pending' ? { ...c, status: 'interrupted' } : c)),
        ownerStopped: reason === 'Stopped by you.',
        ...(state.conflictRepair?.status === 'pending'
          ? { conflictRepair: { status: 'blocked', message: 'Repair interrupted. No automatic retry.' } }
          : {}),
        status: 'stopped',
        checkingInbox: null,
        stopReason: reason,
        stopKind: kind,
        stoppedAt: now()
      });
    });
    restarting.delete(projectId);
    const project = store.get('projects', projectId, { includeDeleted: true });
    recovering.get(state.runId)?.controller.abort();
    outcome?.cancel(state.runId);
    if (state.goalRunId && app?.missionCheck?.runId === state.runId) app.missionCheck.controller.abort();
    if (stopped.ownerStopped || state.offlineRecovery || state.goalRunId) {
      for (const run of store.all('runs')) {
        if (run.missionId === state.runId) app?.active?.get(run.id)?.abort(reason);
      }
    }
    notify({
      key: `autopilot:${state.runId}:stopped`,
      workspace: project.workspace,
      kind: 'attention',
      title: 'Project autopilot stopped',
      message: `${project.name}: ${reason}`
    });
    return stopped;
  }

  function report(state, allRuns = store.all('runs')) {
    const tickets = state.ticketIds.map(key => {
      try {
        return store.get('tickets', key);
      } catch {
        return null;
      }
    });
    const runs = allRuns.filter(run => state.ticketIds.includes(run.ticketId) && run.startedAt >= state.startedAt);
    return {
      tickets: tickets.filter(Boolean).map(ticket => ({
        id: ticket.id,
        title: ticket.title,
        status: ticket.status,
        tokens: ticketSpend(state, allRuns, ticket.id),
        verified: verifiedForDependents(ticket),
        followUps: ticket.verified?.revision === ticket.revision ? ticket.verified.followUps : null
      })),
      runs: runs.length,
      tokens: missionTokens(state, allRuns),
      guidanceTokens: runs
        .filter(r => r.type === 'guidance' && r.missionId === state.runId)
        .reduce((sum, r) => sum + runTokens(r), 0),
      ...(state.offlineRecovery
        ? {
            usage: usageBreakdown(runs),
            allocations: runs.filter(r => r.allocation).map(r => ({ ...r.allocation, used: runTokens(r) }))
          }
        : {}),
      minutes: Math.floor((clock() - Date.parse(state.budget?.startedAt ?? state.startedAt)) / 60000)
    };
  }

  function restartGoal(state) {
    if (
      recovering.has(state.runId) ||
      app.hasActive() ||
      app.closing ||
      app.maintenance ||
      app.writesInFlight ||
      queue.preferences().paused
    )
      return;
    const controller = new AbortController();
    const current = () =>
      !closed &&
      !app.closing &&
      !controller.signal.aborted &&
      read(state.projectId)?.status === 'running' &&
      read(state.projectId)?.runId === state.runId;
    const promise = inspectGoalRestart(app, state, clock, controller.signal)
      .then(({ restart, replies }) => {
        if (!current() || app.maintenance || app.hasActive() || app.writesInFlight || queue.preferences().paused)
          return;
        if (replies.length) app.resumeWorkerReplies(replies);
        write(state.projectId, { restart });
        restarting.delete(state.projectId);
        kick();
      })
      .catch(error => {
        if (current())
          stop(state.projectId, state.ownerStopped ? 'Stopped by you.' : 'Build held after restart. ' + error.message);
      })
      .finally(() => recovering.delete(state.runId));
    recovering.set(state.runId, { controller, promise });
  }
  function check(projectId) {
    const state = read(projectId);
    if (state?.status !== 'running') return;
    if (restarting.has(projectId) && restarting.get(projectId) === state.runId) return restartGoal(state);
    if (state.recovery || state.reconciliation) {
      if (
        !recovering.has(state.runId) ||
        queue.preferences().paused ||
        !missionBudgetAllows(state, store.all('runs'), clock())
      )
        return stop(projectId, 'Local recovery interrupted. Start a new check when ready.');
      return;
    }
    if (state.checkingInbox) {
      if (
        !recovering.has(state.runId) ||
        queue.preferences().paused ||
        !missionBudgetAllows(state, store.all('runs'), clock())
      )
        return stop(projectId, 'Signed-in check interrupted. Inspect the saved result before resuming.');
      return;
    }
    if (state.checkingBlocker) {
      if (
        !recovering.has(state.runId) ||
        queue.preferences().paused ||
        !missionBudgetAllows(state, store.all('runs'), clock())
      )
        return stop(projectId, 'Local investigation interrupted. Review the current plan.');
      return;
    }
    const titled = ticketId => {
      try {
        return store.get('tickets', ticketId).title;
      } catch {
        return 'A ticket';
      }
    };
    const jobs = state.ticketIds
      .filter(id => !state.preflightHolds?.some(h => h.ticketId === id))
      .map(ticketId => ({ ticketId, job: latestJob(ticketId) }));
    const held = jobs.filter(({ job }) => job && ['paused', 'awaiting_approval'].includes(job.status));
    // A confirmed local failure in a current separate copy can be parked. Shared,
    // unknown or interrupted failures still stop everything. Anything else that needs the owner
    // (or waits on something outside Peyton) is skipped while other work runs.
    const failed = held.find(({ ticketId, job }) => {
      if (job.waitingOn !== 'failure') return false;
      try {
        return (
          job.pauseRequested ||
          !containedFailure(
            store.get('runs', job.activeRunId),
            store.get('tickets', ticketId),
            store.get('projects', projectId)
          )
        );
      } catch {
        return true;
      }
    });
    const project = store.get('projects', projectId),
      tickets = store.all('tickets');
    if (state.level === 'L4' && state.scope !== outcomeScope(project))
      return stop(projectId, 'Project execution settings changed. Review before starting again.');
    if (state.level && state.level !== autonomyLevel(project))
      return stop(projectId, 'Project autonomy changed. Review the plan before starting again.');
    if (state.trial) {
      const run = store.where('runs', 'ticketId', state.trial.ticketId).find(r => r.evidenceMissionId === state.runId);
      if (run && run.status !== 'running') {
        if (run.status !== 'succeeded' || !run.capabilityRecovery?.resolvedAt)
          return stop(projectId, run.error || 'The local check did not establish the requested evidence.');
        const finished = write(projectId, {
          status: 'finished',
          finishedAt: now(),
          report: report(state),
          recoveries: [{ ticketId: run.ticketId, at: now(), runId: run.id }]
        });
        notify({
          key: 'autopilot:' + state.runId + ':finished',
          workspace: project.workspace,
          kind: 'complete',
          title: 'Local evidence saved',
          message: titled(run.ticketId) + ' · Review the saved evidence. The queue stays paused.'
        });
        return finished;
      }
      if (!missionBudgetAllows(state, store.all('runs'), clock()))
        return stop(projectId, 'Local mission limit reached.');
      return;
    }
    if (state.heldOnly) {
      if (!missionBudgetAllows(state, store.all('runs'), clock()))
        return stop(projectId, 'Local mission limit reached.');
      if (
        queue.preferences().paused ||
        outcome?.advance(state, project, tickets, jobs, state.conflictRepair.tokens ?? 0)
      )
        return;
      write(projectId, {
        waiting: [
          ...state.preflightHolds,
          ...held.map(({ ticketId, job }) => ({
            ticketId,
            title: titled(ticketId),
            on: job.waitingOn === 'external' ? 'external' : 'owner',
            reason: job.reason
          }))
        ]
      });
      return stop(projectId, state.conflictRepair.message || 'Offline comparison stopped. Holds remain in place.');
    }
    if (failed) {
      const failure =
        state.level &&
        failureRecord(
          store,
          failed.job,
          tickets.find(t => t.id === failed.ticketId),
          project
        );
      if (failure) write(projectId, { failure });
      return stop(projectId, titled(failed.ticketId) + ' failed. ' + failed.job.reason, failure ? 'failed' : 'stopped');
    }
    const goalHistory = state.goalRunId ? store.where('runs', 'projectId', projectId) : undefined;
    if (goalHistory && !goalBudgetKnown(state, goalHistory))
      return stop(projectId, 'Build held. The provider did not report usage for a model turn.');
    const used = report(state, goalHistory);
    if (clock() - Date.parse(state.budget?.startedAt ?? state.startedAt) >= state.limits.maxMinutes * 60000)
      return stop(projectId, `The ${state.limits.maxMinutes}-minute time cap was reached.`);
    if (used.tokens >= state.limits.maxTokens)
      return stop(projectId, `The ${state.limits.maxTokens.toLocaleString('en')}-token cap was reached.`);
    if (
      state.level === 'L4' &&
      !queue.preferences().paused &&
      !app?.closing &&
      !app?.maintenance &&
      !app?.hasActive()
    ) {
      if (startInbox(state, project, tickets)) return;
      // Verify recovered prerequisites before spending the mission on leaf work.
      if (app && !state.conflictRepair && !state.scoped && project.integration) {
        for (const { ticketId, job } of jobs) {
          const ticket = tickets.find(t => t.id === ticketId);
          if (!ticket?.recoveryReceipt?.summary || queueBlockers(ticket, tickets, project).length) continue;
          const route = missingReview(app, state, project, ticket, job);
          if (route?.proof) {
            queueReview(store, queue, state, ticket, route, write);
            queue.kick();
            return;
          }
        }
      }
      if (state.pendingInvestigations?.length && !recovering.has(state.runId)) {
        const [candidate, ...rest] = state.pendingInvestigations;
        const fresh = recoveryPreview(app, project).find(plan => plan.key === candidate.key);
        if (!fresh) return stop(projectId, 'The approved investigation changed. Review the current plan.');
        const updated = write(projectId, { pendingInvestigations: rest, checkingBlocker: fresh.ticketId });
        launchRecovery(project, { ...updated, recovery: fresh }, true);
        return;
      }
      for (const { ticketId, job } of held.filter(item => item.job.waitingOn === 'failure')) {
        const ticket = tickets.find(t => t.id === ticketId);
        const repair = repairableTicket(state, project, ticket, job, store.all('runs'));
        if (repair) {
          queueRepair(
            store,
            queue,
            state,
            ticket,
            repair,
            write,
            'Local check failed · ' +
              ({
                command_mismatch:
                  'Reported commands differ from the recorded activity. Recheck the affected work with fresh command evidence and project checks',
                test_integrity: 'Test integrity check',
                risk_probe: 'Risk evidence check',
                native_assertion:
                  'Native build assertion failed. ' +
                  (repair.reason === 'native_assertion'
                    ? store
                        .get('runs', repair.sourceRunId)
                        .report.checks.find(c => !c.passed)
                        ?.error?.slice(0, 240)
                    : ''),
                local_tests: 'Local test assertion'
              }[repair.reason] || 'Local verification') +
              '. See saved run ' +
              repair.sourceRunId +
              ' for evidence.'
          );
          return;
        }
      }
    }
    const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
    const live = jobs.filter(({ job }) => job && !terminalJobs.includes(job.status));
    const blocked = live.filter(({ job }) => job.status === 'blocked');
    const missing = ticketId =>
      byId.has(ticketId)
        ? queueBlockers(byId.get(ticketId), tickets, project)
        : [{ title: 'the ticket itself (it is in Trash)' }];
    // Held back because another ticket has unfinished work in the same folder.
    const folderHeld = ({ job }) => job.folderWait && byId.has(job.folderWait) && midGate(byId.get(job.folderWait));
    const ready = blocked.filter(item => !folderHeld(item) && !missing(item.ticketId).length);
    if (state.level === 'L4' && !queue.preferences().paused && ready.length) {
      // Promote only unchanged, automatically blocked entries. The queue
      // still rechecks the full dependency graph and all execution gates.
      for (const { ticketId, job } of ready) {
        const ticket = byId.get(ticketId);
        if (
          !ticket ||
          !continuousEntry(job, ticket, project) ||
          ticket.condition ||
          ticket.executionBlocker ||
          ticket.liveConfirmation ||
          ticket.loopGuard ||
          ticket.appConnector ||
          ticket.questions.some(q => !q.answer) ||
          reviewUnresolved(ticket) ||
          folderHolder(ticket, project, tickets, store.all('projects'))
        )
          continue;
        store.put('queue', { ...job, status: 'queued', reason: '', folderWait: null, updatedAt: now() });
      }
    }
    const waiting = [
      ...(state.inboxChecks ?? [])
        .filter(c => !c.passed)
        .map(c => ({
          ticketId: c.ticketId,
          title: c.ticketId ? titled(c.ticketId) : 'Project build',
          on: 'technical',
          reason: c.status
            ? 'Signed-in check · ' +
              c.status +
              (c.previousState ? ' (earlier result on the same files · ' + c.previousState + ')' : '')
            : 'Signed-in Inbox comparison incomplete. Check the ticket for the last result.'
        })),
      ...(state.preflightHolds ?? []),
      ...held.map(({ ticketId, job }) => ({
        ticketId,
        title: titled(ticketId),
        jobId: job.id,
        on: job.waitingOn === 'external' ? 'external' : job.waitingOn === 'failure' ? 'technical' : 'owner',
        reason: job.reason
      })),
      ...blocked
        .filter(item => !ready.includes(item))
        .map(item =>
          folderHeld(item)
            ? { ticketId: item.ticketId, title: titled(item.ticketId), on: 'prerequisite', reason: item.job.reason }
            : {
                ticketId: item.ticketId,
                title: titled(item.ticketId),
                on: 'prerequisite',
                reason: `Waiting for ${missing(item.ticketId)
                  .map(other => other.title)
                  .join(', ')}.`
              }
        )
    ];
    if (state.level === 'L4' && project.integration === true) {
      for (const ticket of tickets.filter(
        t => state.ticketIds.includes(t.id) && t.status === 'review' && eligible(project, t)
      )) {
        const missing = blockers(ticket, tickets);
        const chain = candidateMembers(app, project, ticket, tickets);
        const candidate =
          chain.length && state.checks.findLast(c => c.candidate && chain.every(t => c.ticketIds.includes(t.id)));
        if (candidate) {
          if (candidate.status !== 'passed')
            waiting.push({
              ticketId: ticket.id,
              title: ticket.title,
              on: 'technical',
              reason: candidate.message || 'Checking the candidate.'
            });
          continue;
        }
        if (missing.length)
          waiting.push({
            ticketId: ticket.id,
            title: ticket.title,
            on: 'integration',
            reason: 'Integration needs acceptance of ' + missing.map(t => t.title).join(', ') + '.'
          });
        else {
          const check = state.checks.findLast(c => c.ticketId === ticket.id);
          if (check && check.status !== 'passed')
            waiting.push({
              ticketId: ticket.id,
              title: ticket.title,
              on: 'technical',
              reason: check.message || 'Check interrupted. Inspect the result.'
            });
        }
      }
    }
    const combined = state.checks?.findLast(c => c.ticketIds && !c.candidate);
    if (combined && combined.status !== 'passed')
      waiting.push({
        ticketId: null,
        title: 'Combined build',
        on: 'technical',
        reason: combined.message || 'Combined check interrupted.'
      });
    const delivery = state.checks?.findLast(c => c.ticketId === null && !c.ticketIds);
    if (delivery && delivery.status !== 'passed')
      waiting.push({
        ticketId: null,
        title: 'Project build',
        on: 'technical',
        reason: delivery.message || 'Check incomplete.'
      });
    if (JSON.stringify(waiting) !== JSON.stringify(state.waiting ?? [])) write(projectId, { waiting });
    if (live.some(({ job }) => ['queued', 'running'].includes(job.status))) {
      if (
        ['L3', 'L4'].includes(state.level) &&
        !queue.preferences().paused &&
        !app?.hasActive() &&
        live.some(({ job }) => job.status === 'queued')
      )
        queue.kick();
      return;
    }
    // A blocked entry whose prerequisites were just verified waits for the next queue pass.
    if (ready.length) {
      queue.kick();
      return;
    }
    if (
      state.level === 'L4' &&
      jobs.some(({ job, ticketId }) => job?.status === 'cancelled' && byId.get(ticketId)?.status !== 'done')
    )
      return stop(projectId, 'A queued ticket was cancelled. Review the remaining scope before starting again.');
    if (
      state.level === 'L4' &&
      app?.recoveryScans &&
      held.some(
        ({ job }) =>
          job.status === 'paused' &&
          job.mode === 'continue' &&
          !job.manualPause &&
          !job.pauseRequested &&
          job.waitingOn === 'external' &&
          job.reason?.startsWith('Blocked on Peyton:') &&
          app.recoveryScans.get(job.id) !== job.updatedAt
      )
    ) {
      app.kickDecisionReviews();
      return;
    }
    if (
      state.level === 'L4' &&
      (queue.preferences().paused || outcome?.advance(state, project, tickets, jobs, used.tokens))
    )
      return;
    if (waiting.length) {
      if (state.goalRunId) {
        kick();
        return stop(projectId, 'Build held. ' + waiting.map(row => row.title + ' · ' + row.reason).join(' '));
      }
      const unverified = state.ticketIds
        .map(key => byId.get(key))
        .filter(ticket => ticket?.status === 'review' && !verifiedForDependents(ticket));
      return stop(
        projectId,
        `Nothing else can run until you act. ${waiting.map(item => `${item.title}: ${item.reason}`).join(' ')}` +
          (unverified.length
            ? ` Peyton could not verify ${unverified.map(t => t.title).join(', ')}; review and accept it to unblock its dependants.`
            : ''),
        'waiting'
      );
    }
    if (state.goalRunId) {
      if (
        jobs.some(({ job }) => job?.status !== 'completed') ||
        used.tickets.length !== state.ticketIds.length ||
        used.tickets.some(t => !t.verified)
      )
        return stop(projectId, 'Build held. Missing current ticket verification.');
      return goalDelivery.finish(
        state,
        project,
        state.ticketIds.map(key => byId.get(key)),
        write,
        stop,
        report
      );
    }
    const finished = write(projectId, { status: 'finished', finishedAt: now(), report: used });
    // The delivery manager confirms the exact files and optional deployment
    // before inviting the customer to try the product.
    if (state.ticketIds.length && state.ticketIds.every(key => byId.get(key)?.objectiveId)) return finished;
    const verified = used.tickets.filter(ticket => ticket.verified).length;
    notify({
      key: `autopilot:${state.runId}:finished`,
      workspace: project.workspace,
      kind: 'complete',
      title: state.checks?.some(c => c.candidate && c.status === 'passed')
        ? 'Verified candidate ready for review'
        : 'Project autopilot finished',
      message: `${project.name}: ${verified} of ${used.tickets.length} tickets verified by Peyton and ready for your review, in ${used.minutes} min and ${used.tokens.toLocaleString('en')} tokens.`
    });
    return finished;
  }
  // Autopilot stopped only because nothing could run until the owner acted, and the owner has now approved a
  // decision that re-queued one of the tickets it was waiting on: carry on with the same caps (Gmail L48).
  function resumeAfterOwner(projectId, ticketId) {
    const state = read(projectId);
    if (
      state?.status !== 'stopped' ||
      state.goalRunId ||
      state.offlineRecovery ||
      state.stopKind !== 'waiting' ||
      !(state.waiting ?? []).some(item => item.ticketId === ticketId)
    )
      return null;
    try {
      // Waiting for an answer does not renew the time/token allowance. An
      // explicit Start remains the only way to authorize a fresh mission.
      if (queue.preferences?.().paused || !missionBudgetAllows(state, store.all('runs'), clock())) return null;
      if (state.level && autonomyLevel(store.get('projects', projectId)) !== state.level) return null;
      if (state.level === 'L4' && state.scope !== outcomeScope(store.get('projects', projectId))) return null;
      for (const key of state.ticketIds) {
        const job = queue.current(key);
        if (
          job?.autopilotPaused &&
          job.status === 'paused' &&
          continuousEntry(job, store.get('tickets', key), store.get('projects', projectId)) &&
          !job.budgetHeld &&
          (!job.waitingOn ||
            state.level !== 'L4' ||
            state.waiting?.some(w => w.ticketId === key && w.on === 'prerequisite'))
        )
          queue.action(job.id, 'resume').catch(() => {});
      }
      const resumed = write(projectId, {
        status: 'running',
        stopKind: null,
        stopReason: '',
        stoppedAt: null,
        waiting: []
      });
      kick();
      return resumed;
    } catch (error) {
      console.error('Autopilot:', error.message);
      return null;
    }
  }
  // An accepted prerequisite may itself be outside this mission (already in Review at Start).
  function afterAcceptance(ticket) {
    const state = read(ticket.projectId);
    if (state?.status !== 'stopped' || state.stopKind !== 'waiting' || queue.preferences().paused) return;
    const project = store.get('projects', ticket.projectId);
    if (!['L3', 'L4'].includes(autonomyLevel(project))) return;
    const tickets = projectTickets(project.id);
    for (const wait of state.waiting ?? []) {
      if (wait.on === 'integration' && state.level === 'L4' && state.ticketIds.includes(wait.ticketId)) {
        const review = tickets.find(t => t.id === wait.ticketId);
        if (
          review?.status === 'review' &&
          review.dependencies?.includes(ticket.id) &&
          !blockers(review, tickets).length
        )
          return resumeAfterOwner(project.id, review.id);
      }
      if (wait.on !== 'prerequisite' || !state.ticketIds.includes(wait.ticketId)) continue;
      const child = tickets.find(t => t.id === wait.ticketId);
      const job = queue.current(wait.ticketId);
      if (
        !child?.dependencies?.includes(ticket.id) ||
        queueBlockers(child, tickets, project).length ||
        job?.status !== 'paused' ||
        !job.autopilotPaused ||
        job.manualPause ||
        job.mode !== 'continue' ||
        !planUnchanged(job, child, project)
      )
        continue;
      return resumeAfterOwner(project.id, child.id);
    }
  }
  // Reconcile missed events after a restart or a global pause. Only wait
  // entries tied to this mission may wake it, never an interrupted run.
  function reconcileWaiting(state) {
    if (!state.level || state.trial || queue.preferences().paused || app?.closing || app?.maintenance) return;
    const project = store.all('projects').find(p => p.id === state.projectId);
    if (!project || project.autonomy !== state.level || (state.level === 'L4' && state.scope !== outcomeScope(project)))
      return;
    const tickets = store.all('tickets');
    for (const wait of state.waiting ?? []) {
      if (!state.ticketIds.includes(wait.ticketId)) continue;
      const ticket = tickets.find(t => t.id === wait.ticketId && t.projectId === project.id),
        job = queue.current(wait.ticketId);
      if (
        !ticket ||
        ticket.condition === 'interrupted' ||
        ticket.executionBlocker ||
        ticket.questions.some(q => !q.answer) ||
        ticket.loopGuard ||
        ticket.liveConfirmation ||
        reviewUnresolved(ticket)
      )
        continue;
      if (
        wait.on === 'integration' &&
        ticket.status === 'review' &&
        state.level === 'L4' &&
        !blockers(ticket, tickets).length
      )
        return resumeAfterOwner(project.id, ticket.id);
      if (
        !job ||
        job.mode !== 'continue' ||
        job.manualPause ||
        job.pauseRequested ||
        job.appConnectorOnly ||
        !planUnchanged(job, ticket, project) ||
        queueBlockers(ticket, tickets, project).length ||
        folderHolder(ticket, project, tickets, store.all('projects'))
      )
        continue;
      if (
        (wait.on === 'prerequisite' && job.autopilotPaused && job.status === 'paused') ||
        (wait.jobId === job.id && job.status === 'queued' && ['owner', 'external'].includes(wait.on))
      )
        return resumeAfterOwner(project.id, ticket.id);
    }
  }
  function checkAll() {
    for (const state of store.all('local_settings').filter(item => item.id.startsWith('autopilot:')))
      if (state.status === 'running') check(state.projectId);
      else if (
        app &&
        state.status === 'stopped' &&
        state.goalRunId &&
        state.stopKind === 'stopped' &&
        state.waiting?.length === 1
      ) {
        const resume = reviewContinuation(app, state, clock());
        if (!resume) continue;
        const { job, next } = resume;
        store.atomic(() => {
          store.put('queue', {
            ...job,
            status: 'queued',
            activeRunId: null,
            budgetHeld: false,
            reason: '',
            waitingOn: null,
            approval: null,
            updatedAt: now()
          });
          write(state.projectId, {
            status: 'running',
            stoppedAt: null,
            stopKind: null,
            stopReason: '',
            waiting: [],
            report: null,
            reviewContinuation: next
          });
        });
        queue.kick();
        kick();
      } else if (state.status === 'stopped' && state.stopKind === 'waiting') reconcileWaiting(state);
      else if (
        state.status === 'stopped' &&
        state.stopKind === 'failed' &&
        state.failure &&
        !queue.preferences().paused
      ) {
        const { ticketId } = state.failure;
        const project = store.all('projects').find(p => p.id === state.projectId);
        const ticket = store.all('tickets').find(t => t.id === ticketId);
        if (
          !project ||
          (state.level === 'L4' && state.scope !== outcomeScope(project)) ||
          !ticket ||
          !missionBudgetAllows(state, store.all('runs'), clock()) ||
          !resolvedFailure(state, latestJob(ticketId), ticket, project, store.all('runs'))
        )
          continue;
        write(project.id, {
          stopKind: 'waiting',
          waiting: [{ ticketId }],
          failure: null,
          recoveries: [...(state.recoveries ?? []), { ticketId, at: now(), runId: state.failure.runId }]
        });
        resumeAfterOwner(project.id, ticketId);
      }
  }
  function kick() {
    if (scheduled || closed) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (closed) return;
      try {
        checkAll();
      } catch (error) {
        console.error('Autopilot:', error.message);
      }
    });
  }
  return {
    start,
    restartingGoal: projectId => restarting.has(projectId),
    disarm,
    stop,
    status: projectId => read(projectId),
    refreshGuidanceReport(projectId, missionId) {
      const state = read(projectId);
      if (state?.runId === missionId && state.status === 'stopped' && state.report)
        write(projectId, { report: report(state) });
    },
    resumeAfterOwner,
    afterAcceptance,
    check,
    kick,
    close: () => {
      closed = true;
      for (const entry of recovering.values()) entry.controller.abort();
      return Promise.all([
        goalDelivery?.close(),
        outcome?.close(),
        ...[...recovering.values()].map(item => item.promise)
      ]);
    }
  };
}

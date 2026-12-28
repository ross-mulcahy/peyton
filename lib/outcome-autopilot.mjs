import { nativeContract } from './native-checks.mjs';
import { recoveredProof } from './recovered-review.mjs';
import { changedFiles, verifiedForDependents } from './autonomy.mjs';
import { reviewApplies } from './code-review.mjs';
import { connectorBlocksWork } from './app-connector.mjs';
import { proposeRepair } from './model-repair.mjs';
import { candidateMembers } from './verified-candidate.mjs';
import { checkGroup, compatibleReviews } from './integration-group.mjs';
import { replanFor, replanNote } from './replanning.mjs';
import { createHash } from 'node:crypto';
import { id, now } from './store.mjs';
import { canCheckDelivery, checkIntegration, eligible } from './integration.mjs';
import { containedFailure } from './failure-scope.mjs';
import { checksAfterBuild } from './verification.mjs';
import { planUnchanged, planSignature, maxCheckFixAttempts } from './queue.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { missionBudgetAllows, outcomeScope } from './mission-budget.mjs';
import { blockers } from './planning.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clear = (t, allowAssertion = false) =>
  !t.questions.some(q => !q.answer) &&
  !reviewUnresolved(t) &&
  (!t.executionBlocker || allowAssertion) &&
  !t.liveConfirmation &&
  t.condition !== 'workflow_loop' &&
  !t.loopGuard &&
  !t.phases.some(
    p =>
      p.checksPending ||
      p.reviewPending ||
      p.checkFailures > maxCheckFixAttempts ||
      p.reviewFailures > maxCheckFixAttempts
  );
const continuous = job => job?.mode === 'continue' && !job.manualPause && !job.pauseRequested && !job.appConnectorOnly;

// A failure is an observation, never permission to retry a shared run. Only
// later, successful work on the same approved queue entry can clear the stop.
export function failureRecord(store, job, ticket, project) {
  if (!ticket || !continuous(job) || !planUnchanged(job, ticket, project)) return null;
  const run = store.where('runs', 'ticketId', ticket.id).find(r => r.id === job.activeRunId);
  if (
    !run?.phaseId ||
    run.status !== 'failed' ||
    !run.endedAt ||
    run.projectId !== project.id ||
    run.queueId !== job.id ||
    run.revision !== ticket.revision ||
    !['execute', 'verification', 'review'].includes(run.type)
  )
    return null;
  return {
    ticketId: ticket.id,
    jobId: job.id,
    runId: run.id,
    phaseId: run.phaseId,
    type: run.type,
    endedAt: run.endedAt,
    revision: ticket.revision,
    plan: planSignature(ticket, project),
    copy: ticket.workCopy?.path ?? '',
    isolation: project.isolation
  };
}
export function resolvedFailure(state, job, ticket, project, runs) {
  const f = state.failure;
  if (
    !f ||
    !continuous(job) ||
    job.id !== f.jobId ||
    job.status !== 'completed' ||
    !ticket ||
    ticket.id !== f.ticketId ||
    ticket.revision !== f.revision ||
    ticket.projectId !== project.id ||
    state.level !== project.autonomy ||
    f.isolation !== project.isolation ||
    (ticket.workCopy?.path ?? '') !== f.copy ||
    !['review', 'done'].includes(ticket.status) ||
    !clear(ticket) ||
    !planUnchanged(job, ticket, project) ||
    planSignature(ticket, project) !== f.plan ||
    !ticket.phases.every(p => p.status === 'completed')
  )
    return false;
  const later = runs
    .filter(
      r =>
        r.ticketId === ticket.id &&
        r.revision === ticket.revision &&
        r.id !== f.runId &&
        r.startedAt >= f.endedAt &&
        ['execute', 'verification', 'review'].includes(r.type)
    )
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const proof = later.findLast(r => r.phaseId === f.phaseId && r.type === f.type);
  return Boolean(
    proof?.endedAt &&
    proof.queueId === job.id &&
    proof.projectId === project.id &&
    later.slice(later.indexOf(proof)).every(r => r.status === 'succeeded') &&
    (f.type === 'verification'
      ? proof.report?.passed
      : f.type === 'review'
        ? proof.review?.verdict === 'approve'
        : proof.result?.outcome === 'completed')
  );
}

export function repairableTicket(state, project, ticket, job, runs, integration = false) {
  if (
    state.level !== 'L4' ||
    project.autonomy !== 'L4' ||
    project.isolation !== 'ticket' ||
    !continuous(job) ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    job.accessMode !== 'inherit' ||
    job.projectId !== project.id ||
    job.ticketId !== ticket.id ||
    !state.ticketIds.includes(ticket.id) ||
    !clear(ticket, !integration) ||
    !planUnchanged(job, ticket, project) ||
    state.repairs?.some(r => r.ticketId === ticket.id) ||
    ticket.workCopy?.status !== 'active' ||
    ticket.workCopy.folder !== project.path ||
    !ticket.workCopy.path ||
    ticket.workCopy.path === project.path
  )
    return null;
  const history = runs.filter(
    r => r.ticketId === ticket.id && r.projectId === project.id && r.revision === ticket.revision
  );
  const last = history.filter(r => ['execute', 'verification', 'review'].includes(r.type)).at(-1);
  if (!last || last.queueId !== job.id || last.context?.project?.path !== ticket.workCopy.path) return null;
  if (integration) {
    if (
      job.status !== 'completed' ||
      ticket.status !== 'review' ||
      last.status !== 'succeeded' ||
      !ticket.phases.every(p => p.status === 'completed')
    )
      return null;
  } else if (
    job.status !== 'paused' ||
    job.waitingOn !== 'failure' ||
    last.id !== job.activeRunId ||
    last.startedAt < state.startedAt ||
    ((ticket.executionBlocker || last.recoveryOf) && last.failureKind !== 'native_assertion') ||
    last.postBuild ||
    !containedFailure(last, ticket, project)
  )
    return null;
  const build = history.findLast(
    r =>
      r.type === 'execute' &&
      r.allowEdits &&
      r.queueId === job.id &&
      r.context?.project?.path === ticket.workCopy.path &&
      (r.status === 'succeeded' || r === last)
  );
  const index = ticket.phases.findIndex(p => p.id === build?.phaseId);
  if (
    index < 0 ||
    (last.failureKind === 'native_assertion' &&
      (!last.recoveryOf || build?.id !== last.recoveryOf || last.phaseId !== build.phaseId)) ||
    ticket.phases.slice(index).some(p => p.assignment?.provider === 'manual') ||
    (!integration && last.type === 'execute' && last !== build) ||
    (integration && !checksAfterBuild(project, ticket.phases[index], ticket))
  )
    return null;
  return { index, reason: integration ? 'Integration assertion failed' : last.failureKind, sourceRunId: last.id };
}

// Re-enter the ordinary queue. No access overrides, generated answers, new
// scope, inherited paid approval or automatic acceptance.
export function queueRepair(store, queue, state, ticket, repair, write, message) {
  const at = now();
  store.atomic(() => {
    const plan = replanFor(ticket, store.get('runs', repair.sourceRunId), repair.reason);
    const next = {
      ...ticket,
      replans: [...(ticket.replans ?? []).slice(-9), { ...plan, at }],
      status: 'ready',
      condition: 'checks_failed',
      updatedAt: at,
      phases: ticket.phases.map((p, i) => (i < repair.index ? p : { ...p, status: 'pending', evidence: '' })),
      notes: [
        ...ticket.notes,
        { id: id(), source: 'autopilot', createdAt: at, text: message.slice(0, 600) + '\n' + replanNote(plan) }
      ]
    };
    if (repair.reason === 'native_assertion') delete next.executionBlocker;
    delete next.verified;
    store.put('tickets', next);
    const job = queue.current(ticket.id);
    if (job)
      store.put('queue', {
        ...job,
        status: 'cancelled',
        reason: 'Replaced by a bounded outcome repair.',
        updatedAt: at
      });
    const replacement = queue.enqueue({ ticketId: ticket.id, mode: 'continue', accessMode: 'inherit' });
    write(state.projectId, {
      replans: [...(state.replans ?? []), plan],
      repairs: [
        ...state.repairs,
        { ...repair, at, ticketId: ticket.id, revision: ticket.revision, jobId: replacement.id }
      ]
    });
  });
}

// Completed phases can predate today's review gate, or a worker can finish
// without edits after an earlier blocked edit. Integration is only a trigger.
// Return the actual change to the ordinary check -> independent review queue.
export function missingReview(app, state, project, ticket, job) {
  if (
    state.scoped ||
    state.trial ||
    state.level !== 'L4' ||
    project.autonomy !== 'L4' ||
    !project.integration ||
    project.isolation !== 'ticket' ||
    !state.ticketIds.includes(ticket.id) ||
    state.reviewRoutes?.some(r => r.ticketId === ticket.id) ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    ticket.projectId !== project.id ||
    ticket.status !== 'review' ||
    !eligible(project, ticket) ||
    ticket.workCopy.folder !== project.path ||
    ticket.workCopy.path === project.path ||
    verifiedForDependents(ticket) ||
    !clear(ticket) ||
    ticket.appConnector ||
    connectorBlocksWork(project, ticket) ||
    ticket.condition === 'interrupted' ||
    ticket.phases.some(p => p.status !== 'completed') ||
    !continuous(job) ||
    job.status !== 'completed' ||
    job.ticketId !== ticket.id ||
    job.projectId !== project.id ||
    job.accessMode !== 'inherit' ||
    job.waitingOn === 'failure'
  )
    return null;
  const history = app.store.where('runs', 'ticketId', ticket.id).filter(r => r.revision === ticket.revision);
  const build = history.findLast(r => r.type === 'execute' && changedFiles(r));
  const phase = ticket.phases.find(p => p.id === build?.phaseId);
  const proof =
    build &&
    ticket.recoveryReceipt?.summary &&
    recoveredProof(
      ticket,
      build,
      history,
      app.store.all('local_settings').find(r => r.id === 'recovery-evidence:' + ticket.recoveryReceipt.missionId),
      nativeContract(app, project, ticket)
    );
  if (ticket.recoveryReceipt?.summary && !proof) return null;
  if (
    !build ||
    build.projectId !== project.id ||
    (!proof && (build.status !== 'succeeded' || build.claimCheck?.passed !== true)) ||
    build.appConnector ||
    build.context?.project?.path !== ticket.workCopy.path ||
    build.context.project.projectFolder !== project.path ||
    build.context.ticket?.workCopy?.path !== ticket.workCopy.path ||
    !checksAfterBuild(project, phase, ticket) ||
    !reviewApplies(app.store, {
      workspace: project.workspace,
      provider: build.provider,
      allowEdits: build.allowEdits,
      phase,
      changedFiles: 1
    }) ||
    !app.allowedProviders(project.workspace).includes(phase.assignment?.provider || ticket.provider) ||
    (!proof &&
      history
        .slice(history.indexOf(build) + 1)
        .some(r => r.type === 'review' || (['execute', 'verification'].includes(r.type) && r.status !== 'succeeded')))
  )
    return null;
  return {
    ticketId: ticket.id,
    revision: ticket.revision,
    phaseId: phase.id,
    buildRunId: build.id,
    ...(proof ? { proof } : {})
  };
}

export function queueReview(store, queue, state, ticket, route, write) {
  store.atomic(() => {
    const at = now();
    const next = {
      ...ticket,
      status: 'ready',
      condition: route.proof ? 'review_pending' : 'checks_pending',
      updatedAt: at,
      phases: ticket.phases.map(p =>
        p.id !== route.phaseId
          ? p
          : {
              ...p,
              status: 'pending',
              ...(route.proof
                ? {
                    reviewPending: {
                      buildRunId: route.buildRunId,
                      revision: ticket.revision,
                      backfill: true,
                      at,
                      checksRunId: route.proof.checksRunId,
                      recovered: route.proof,
                      checks:
                        ticket.recoveryReceipt.summary +
                        (state.inboxChecks?.find(c => c.ticketId === ticket.id && c.passed && c.contentChecked)
                          ? '\nBoth signed copies opened the saved account without Keychain interaction, rendered two real messages at two widths and reopened the first.'
                          : '')
                    }
                  }
                : {
                    checksPending: {
                      runId: route.buildRunId,
                      revision: ticket.revision,
                      reviewAfter: true,
                      at,
                      backfill: true
                    }
                  })
            }
      )
    };
    delete next.verified;
    store.put('tickets', next);
    const job = queue.enqueue({ ticketId: ticket.id, mode: 'continue', accessMode: 'inherit' });
    write(state.projectId, { reviewRoutes: [...(state.reviewRoutes ?? []), { ...route, at, jobId: job.id }] });
  });
}

// Persist an attempt before dispatch. A crash or uncertain check never causes
// the same candidate to run again in the background.
export function createOutcomeChecks(app, read, write, kick, clock) {
  const { store, queue } = app;
  const controller = new AbortController();
  let active, timer, operation;
  function beginCheck(state) {
    operation = { runId: state.runId, projectId: state.projectId, controller: new AbortController() };
    app.missionCheck = operation;
    return operation.controller.signal;
  }
  function finishCheck() {
    if (app.missionCheck === operation) app.missionCheck = null;
    operation = null;
    active = null;
    kick();
  }
  function advance(state, project, tickets, jobs, usedTokens = 0) {
    if (state.level !== 'L4' || project.autonomy !== 'L4' || queue.preferences().paused || app.closing) return false;
    if (active) return true;
    if (state.scope !== outcomeScope(project)) return false;
    const reviews = state.heldOnly
      ? []
      : tickets.filter(
          t =>
            state.ticketIds.includes(t.id) &&
            t.status === 'review' &&
            !state.inboxChecks?.some(c => c.ticketId === t.id && !c.passed) &&
            eligible(project, t) &&
            !reviewUnresolved(t) &&
            !t.questions?.some(q => !q.answer) &&
            !t.executionBlocker &&
            !t.liveConfirmation &&
            !t.loopGuard
        );
    const key = t =>
      digest([
        t.id,
        t.revision,
        t.updatedAt,
        project.updatedAt,
        tickets.filter(x => x.projectId === project.id && x.status === 'done').map(x => [x.id, x.revision])
      ]);
    const chains = state.conflictRepair
      ? []
      : reviews
          .map(t => candidateMembers(app, project, t, tickets))
          .filter(
            group => group.length && !group.some(t => state.inboxChecks?.some(c => c.ticketId === t.id && !c.passed))
          );
    const remaining = reviews.filter(t => !chains.some(group => group.some(member => member.id === t.id)));
    const candidate = chains
      .sort((a, b) => b.length - a.length)
      .find(group => !state.checks.some(c => c.candidate && group.every(t => c.ticketIds.includes(t.id))));
    const target =
      !candidate &&
      project.integration === true &&
      remaining.find(t => !blockers(t, tickets).length && !state.checks.some(c => c.key === key(t)));
    const members = candidate ?? compatibleReviews(project, remaining, tickets);
    const groupKey = digest([candidate ? 'candidate' : 'combined', members.map(key)]);
    const requested = !target && state.scoped && state.conflictRepair?.status === 'requested';
    const combined = !target && members.length > 1 && !state.checks.some(c => c.key === groupKey);
    const deliveryKey = digest([
      project.updatedAt,
      tickets.filter(t => t.projectId === project.id).map(t => [t.id, t.revision, t.status, t.updatedAt])
    ]);
    if (
      !requested &&
      !target &&
      !combined &&
      (state.scoped || !canCheckDelivery(project) || state.checks.some(c => c.key === deliveryKey))
    )
      return false;
    if (app.maintenance || app.hasActive() || app.reviewPumping || app.writesInFlight) {
      timer ??= setTimeout(() => {
        timer = null;
        kick();
      }, 1000);
      return true;
    }
    if (requested) {
      const current = () => {
        const s = read(project.id);
        return s?.runId === state.runId && s.status === 'running' && s.conflictRepair?.status === 'pending';
      };
      // Reserve the one attempt durably before contacting a provider.
      write(project.id, { conflictRepair: { ...state.conflictRepair, status: 'pending' } });
      active = app
        .maintain(
          async () => {
            const remaining =
              Date.parse(state.budget?.startedAt ?? state.startedAt) + state.limits.maxMinutes * 60000 - clock();
            if (remaining <= 0 || !current()) return;
            const stop = new AbortController();
            const signal = AbortSignal.any([
              beginCheck(state),
              controller.signal,
              stop.signal,
              AbortSignal.timeout(
                Math.max(1, Math.floor(Math.min(remaining, state.conflictRepair.held ? 600000 : 300000)))
              )
            ]);
            const timer = setInterval(() => {
              if (app.closing || queue.preferences().paused || !current()) stop.abort();
            }, 500);
            app.repairProject = project.id;
            try {
              const conflictRepair = await proposeRepair(
                app,
                project,
                state,
                signal,
                current,
                state.limits.maxTokens - usedTokens
              );
              if (current()) write(project.id, { conflictRepair });
            } finally {
              clearInterval(timer);
              app.repairProject = null;
            }
          },
          { resetConnector: false }
        )
        .catch(() => {
          if (current())
            write(project.id, { conflictRepair: { status: 'blocked', message: 'Interrupted. No automatic retry.' } });
        })
        .finally(finishCheck);
      return true;
    }
    const attempt = {
      key: target ? key(target) : combined ? groupKey : deliveryKey,
      ...(combined ? { ticketIds: members.map(t => t.id) } : {}),
      ...(candidate ? { candidate: true } : {}),
      ticketId: target?.id ?? null,
      at: now(),
      status: 'pending'
    };
    write(project.id, { checks: [...state.checks, attempt] });
    active = app
      .maintain(
        async () => {
          let result;
          try {
            const remaining =
              Date.parse(state.budget?.startedAt ?? state.startedAt) + state.limits.maxMinutes * 60000 - clock();
            const signal = AbortSignal.any([
              beginCheck(state),
              controller.signal,
              AbortSignal.timeout(Math.max(1, Math.min(300000, Math.floor(remaining))))
            ]);
            result = combined
              ? await checkGroup(
                  app,
                  project,
                  members,
                  signal,
                  members.length === state.ticketIds.length ? state.conflictRepair : undefined,
                  !!candidate
                )
              : await checkIntegration(app, project, target, signal);
          } catch (error) {
            result = { passed: false, message: error.message, repairable: error.repairable };
          }
          const current = read(project.id);
          if (app.closing || current?.runId !== state.runId || current.status !== 'running') return;
          const updated = write(project.id, {
            checks: current.checks.map(c =>
              c.key === attempt.key
                ? {
                    ...attempt,
                    status: result.passed ? 'passed' : 'failed',
                    message: result.message,
                    fingerprint: result.fingerprint
                  }
                : c
            )
          });
          if (
            !target ||
            (!result.passed && !result.repairable) ||
            app.closing ||
            updated.status !== 'running' ||
            updated.scope !== outcomeScope(project) ||
            queue.preferences().paused ||
            !missionBudgetAllows(updated, store.all('runs'), clock())
          )
            return;
          const fresh = store.get('tickets', target.id);
          const job = jobs.find(j => j.ticketId === target.id)?.job;
          if (
            fresh.updatedAt !== target.updatedAt ||
            store.get('projects', project.id).updatedAt !== project.updatedAt ||
            queue.current(target.id)
          )
            return;
          if (result.passed) {
            const route = missingReview(app, updated, project, fresh, job);
            if (route) queueReview(store, queue, updated, fresh, route, write);
            return;
          }
          const repair = repairableTicket(updated, project, fresh, job, store.all('runs'), true);
          if (repair) queueRepair(store, queue, updated, fresh, repair, write, result.message);
        },
        { resetConnector: false }
      )
      .catch(error => console.error('Outcome check:', error.message))
      .finally(finishCheck);
    return true;
  }
  return {
    advance,
    cancel(runId) {
      if (operation?.runId === runId) operation.controller.abort();
    },
    close: async () => {
      clearTimeout(timer);
      controller.abort();
      await active;
    }
  };
}

export function recordControl(store, projectId, kind) {
  const key = 'controls:' + projectId;
  const current = store.all('local_settings').find(r => r.id === key) ?? { id: key, projectId, since: now() };
  store.put('local_settings', { ...current, [kind]: (current[kind] ?? 0) + 1 });
}

import { evidenceResume } from './step-evidence.mjs';
import { regressionPlan } from './regression-update.mjs';
import { heldUnitRepair } from './mission-budget.mjs';
import { historicalPlan } from './historical-evidence.mjs';
import { evidencePlan } from './evidence-reconciliation.mjs';
import { repairOffer } from './verification-repair.mjs';
import { heldVerification, routeMessage } from './verification-routing.mjs';
import { reconciliationPlan, previousCopy, copyRoute } from './working-reconciliation.mjs';
import { incrementalPlan, reviewedPlan } from './incremental-plan.mjs';
import { recoveryPreview } from './blocker-recovery.mjs';
import { restrictedWorker } from './native-candidate.mjs';
import { matchingClips } from './desktop-recordings.mjs';
import { stepIds } from './build-steps.mjs';
import { checkpointCandidate, stoppedBuild } from './checkpoint-review.mjs';
import { eligible } from './integration.mjs';
import { heldReplan, desktopReplan } from './replanning.mjs';
import { decisionGroups, decisionEligible } from './decision-groups.mjs';
import { nativeAssertion, historicalRefusal, containedFailure } from './failure-scope.mjs';
import { dispatchBlockers } from './autonomy.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { folderHolder, planChangedReason, planUnchanged } from './queue.mjs';
import { checksAfterBuild, verificationPhase } from './verification.mjs';
import { meteredProviders } from './providers.mjs';
import { desktopObstacle, nativeObstacle, nativeRequest } from './native-recovery.mjs';
import { connectorBlocksWork } from './app-connector.mjs';
import { activeSigning } from './code-signing.mjs';

import { fail } from './store.mjs';

// Explicit opt-in can release a manual hold on a current local blocker or
// retry earlier exact-build refusals or app assertions. Other failures stay held.
function resumable(app, job, ticket, project) {
  if (
    project.autonomy !== 'L4' ||
    project.isolation !== 'ticket' ||
    job?.status !== 'paused' ||
    job.pauseRequested ||
    job.mode !== 'continue' ||
    job.accessMode !== 'inherit' ||
    job.appConnectorOnly ||
    ticket.executionBlocker?.owner !== 'peyton' ||
    !planUnchanged(job, ticket, project)
  )
    return false;
  if (job.waitingOn !== 'failure') return Boolean(job.manualPause);
  const last = app.store.where('runs', 'ticketId', ticket.id).find(r => r.id === job.activeRunId);
  // Earlier hosts compared restricted worker snapshots against broader host permissions.
  // Retry only that refusal. Freshness is checked again before executing anything.
  if (
    !job.manualPause &&
    last?.type === 'verification' &&
    last.status === 'failed' &&
    !last.appConnector &&
    last.queueId === job.id &&
    last.revision === ticket.revision &&
    last.recoveryOf === ticket.executionBlocker.runId &&
    last.failureKind === 'native_evidence' &&
    last.report?.checks?.length === 1 &&
    last.report.checks[0].kind === 'candidate-mismatch' &&
    last.context?.project?.permissions?.length &&
    !last.workerScopeChecked &&
    ticket.scopeRetryOf !== last.recoveryOf
  ) {
    const history = app.store.where('runs', 'ticketId', ticket.id);
    const worker = history.find(r => r.id === last.recoveryOf);
    if (
      history.at(-1)?.id === last.id &&
      restrictedWorker(worker) &&
      worker.queueId === job.id &&
      worker.revision === ticket.revision &&
      worker.type === 'execute' &&
      worker.status === 'succeeded'
    )
      return 'scopeRetry';
  }
  const failures = last?.report?.checks?.filter(c => !c.passed) ?? [];
  const reference = nativeRequest(ticket.executionBlocker).referenceBuild;
  const observed = last?.report?.checks?.find(c => c.kind === 'native-smoke' && c.passed)?.nativeBuild;
  return (
    last?.type === 'verification' &&
    last.status === 'failed' &&
    !last.appConnector &&
    last.queueId === job.id &&
    last.revision === ticket.revision &&
    last.recoveryOf === ticket.executionBlocker.runId &&
    failures.length === 1 &&
    ((reference &&
      !job.manualPause &&
      last.failureKind === 'native_evidence' &&
      failures[0].kind === 'required-evidence' &&
      /^\d+$/.test(observed ?? '') &&
      observed !== reference &&
      failures[0].error === 'Expected build ' + reference + '. Received ' + observed + '.' &&
      last.report.checks.some(c => c.kind === 'worker-build' && c.passed && c.runId === last.recoveryOf) &&
      app.store
        .where('runs', 'ticketId', ticket.id)
        .findLast(r => ['execute', 'verification', 'review'].includes(r.type))?.id === last.id) ||
      (failures[0].kind === 'candidate-mismatch' &&
        last.failureKind === 'native_evidence' &&
        Boolean(nativeRequest(ticket.executionBlocker).historical)) ||
      (failures[0].exitCode === undefined && nativeAssertion(last.report, ticket.executionBlocker, true)) ||
      (historicalRefusal(last) && containedFailure(last, ticket, project)))
  );
}

// Older missions could inherit an investigation even when the owner selected
// a newer draft. Only reoffer a pre-worker refusal against the exact saved
// parent. The runner must still verify both the queue history and Git chain.
export function preflightRetry(history, job, ticket, phase, previous) {
  const last = history.at(-1);
  const scopeError = 'The local step could not be scoped to this checkpoint.';
  const obsoleteError = 'The working copy changed after investigation. Inspect the new checkpoint before retrying.';
  if (
    previous?.status !== 'stopped' ||
    !previous.offlineRecovery ||
    previous.ticketIds?.length !== 1 ||
    previous.ticketIds[0] !== ticket.id ||
    !last?.unit?.sha ||
    job.activeRunId !== last.id ||
    last.missionId !== previous.runId
  )
    return;
  // Accept one failed preflight, or a stale investigation refusal followed
  // immediately by the old build-only gate rejecting a diagnostic step.
  const scoped = last.error === scopeError && last.efficiency?.skills?.some(s => s.id === 'peyton-diagnose');
  const chained = scoped && previous.investigation?.preflight && previous.investigation.runId === history.at(-2)?.id;
  const attempts = history.slice(chained ? -2 : -1);
  const check = history.at(-attempts.length - 1),
    parent = history.at(-attempts.length - 2);
  if (
    (!scoped && (!previous.investigation || last.unit.sha === previous.investigation.sha)) ||
    (chained && previous.investigation.sha !== last.unit.sha) ||
    !parent?.sourceCheckpoint?.changed ||
    parent.sourceCheckpoint.sha !== last.unit.sha ||
    parent.type !== 'execute' ||
    check?.type !== 'verification' ||
    check.postBuild?.buildRunId !== parent.id ||
    check.postBuild.checkpoint?.sha !== last.unit.sha ||
    ![parent, check, ...attempts].every(
      r =>
        r.revision === ticket.revision &&
        r.phaseId === phase.id &&
        r.projectId === ticket.projectId &&
        r.ticketId === ticket.id
    ) ||
    attempts.some(
      r =>
        r.unit?.sha !== last.unit.sha ||
        r.unit.parentId !== parent.id ||
        r.queueId !== job.id ||
        r.status !== 'failed' ||
        r.type !== 'execute' ||
        r.usage ||
        r.activityLedger ||
        r.result ||
        r.sourceCheckpoint ||
        r.providerSession ||
        r.error !== (r === last && scoped ? scopeError : obsoleteError)
    )
  )
    return;
  return { runId: last.id, sha: last.unit.sha, phaseId: phase.id, preflight: true };
}

export function selectionScope(app, project, limits) {
  if (limits.selection === undefined) return null;
  const items = limits.selection;
  if (project.autonomy !== 'L4' || limits.evidenceTicketId !== undefined || !Array.isArray(items) || !items.length)
    throw fail('Select one or more L4 tickets.');
  const { plan, rows } = missionReadiness(app, project);
  const selected = new Set();
  for (const item of items) {
    const row = rows.find(r => r.ticketId === item?.ticketId);
    if (
      !row ||
      selected.has(row.ticketId) ||
      JSON.stringify(limits.plan) !== JSON.stringify(plan) ||
      row.queueVersion !== item.queueVersion ||
      (row.replan?.key && (!limits.checkedReplans?.has(row.replan.key) || item.replanKey !== row.replan.key)) ||
      Boolean(item.ownerOnly) !== Boolean(row.ownerOnly) ||
      (!row.reviewOnly &&
        !row.ownerOnly &&
        !row.preflightOnly &&
        !row.resumeEligible &&
        !['ready', 'recovery'].includes(row.status)) ||
      Boolean(row.resumeEligible) !== (item.resumeHeld === true)
    )
      throw fail('Review current tickets and queue holds before starting.', 409);
    selected.add(row.ticketId);
  }
  return selected;
}

export function missionReadiness(app, project, selected = null) {
  const { store, queue } = app;
  const tickets = store.all('tickets'),
    projects = store.all('projects');
  const open = tickets.filter(t => t.projectId === project.id && t.status !== 'done');
  const plan = [project.updatedAt, ...open.map(t => [t.id, t.updatedAt])];
  const groups = decisionGroups(project, tickets, store.all('local_settings'));
  const investigations = recoveryPreview(app, project);
  const rows = open.map(ticket => {
    const phase = ticket.phases.find(p => p.status !== 'completed'),
      job = queue.current(ticket.id);
    const provider = phase?.assignment?.provider || ticket.provider;
    const local = verificationPhase(project, phase, ticket) || checksAfterBuild(project, phase, ticket);
    const verification = local
      ? [
          project.testProfile.native ? 'Native check' : 'Project checks',
          activeSigning(project) ? 'signed' : '',
          project.testProfile.browser ? 'browser' : ''
        ]
          .filter(Boolean)
          .join(' · ')
      : 'Worker evidence';
    const row = (status, reason, evidenceOnly = false) => ({
      ticketId: ticket.id,
      title: ticket.title,
      status,
      reason,
      verification,
      evidenceOnly,
      queueVersion: job?.updatedAt ?? null
    });
    if (!phase)
      return {
        ...row('review', 'Final acceptance stays with you.'),
        reviewOnly:
          project.autonomy === 'L4' &&
          project.integration === true &&
          ticket.status === 'review' &&
          eligible(project, ticket)
      };
    const writer = open.find(t => t.recoveryGroup?.members.includes(ticket.id));
    if (writer && !job?.manualPause && !ticket.questions.some(q => !q.answer) && !reviewUnresolved(ticket))
      return row('held', 'Shared repair in progress · ' + writer.title);
    if (
      job?.status === 'paused' &&
      job.activeRunId &&
      planUnchanged(job, ticket, project) &&
      !connectorBlocksWork(project, ticket) &&
      !dispatchBlockers(ticket, tickets, project).length
    ) {
      const worker = store.where('runs', 'ticketId', ticket.id).at(-1);
      const checkpoint = checkpointCandidate(store, project, ticket, job, worker);
      if (checkpoint)
        return { ...row('ready', 'Verify the saved Git change locally before independent review.'), checkpoint };
    }
    const historical = historicalPlan(store, project, ticket, job);
    if (historical) {
      plan.push([ticket.id, historical.key, historical.manual]);
      return {
        ...row(
          historical.manual ? 'held' : 'ready',
          (historical.manual
            ? 'Paused by you. Select this ticket alone to resume only the local evidence check. '
            : 'Recheck the reviewed checkpoint and clear the obsolete technical hold. ') +
            'No worker, account access or acceptance.'
        ),
        reconciliation: historical,
        verificationOnly: true,
        resumeEligible: historical.manual
      };
    }
    const replan = heldReplan(app, project, ticket, job);
    const previousMission = store.all('local_settings').find(state => state.id === 'autopilot:' + project.id);
    const retry =
      project.autonomy === 'L4' &&
      project.isolation === 'ticket' &&
      job?.status === 'paused' &&
      !job.manualPause &&
      ['failure', 'owner'].includes(job.waitingOn) &&
      job.accessMode === 'inherit' &&
      !ticket.executionBlocker &&
      !ticket.appConnector &&
      !ticket.recoveryGroup &&
      !ticket.riskFirst &&
      ticket.workCopy?.status === 'active' &&
      planUnchanged(job, ticket, project) &&
      !meteredProviders.includes(provider) &&
      app.allowedProviders(project.workspace).includes(provider) &&
      (regressionPlan(store, project, ticket, job, previousMission, true) ??
        heldUnitRepair(store.where('runs', 'ticketId', ticket.id), job, ticket, phase, project, previousMission) ??
        (job.waitingOn === 'failure' &&
          preflightRetry(store.where('runs', 'ticketId', ticket.id), job, ticket, phase, previousMission)));
    const resume = Boolean(replan || retry) || resumable(app, job, ticket, project);
    if (
      (!resume && job?.manualPause) ||
      (job?.pauseRequested &&
        !(
          job.autopilotPaused &&
          !job.manualPause &&
          job.waitingOn === 'external' &&
          ticket.executionBlocker?.owner === 'peyton' &&
          planUnchanged(job, ticket, project)
        )) ||
      job?.appConnectorOnly ||
      (job && job.mode !== 'continue')
    )
      return row('held', 'Keep the existing queue hold.');
    if (
      ticket.condition === 'interrupted' ||
      ticket.condition === 'workflow_loop' ||
      ticket.loopGuard ||
      (!resume && job?.waitingOn === 'failure') ||
      /^Peyton restarted\./.test(job?.reason ?? '')
    )
      return row('held', 'Inspect the previous attempt before resuming.');
    if (ticket.questions.some(q => !q.answer) || reviewUnresolved(ticket))
      return {
        ...row('owner', 'Resolve the open questions or decision review.'),
        ownerOnly: Boolean(
          project.autonomy === 'L4' &&
          job?.status === 'paused' &&
          job.waitingOn === 'owner' &&
          !job.manualPause &&
          !ticket.executionBlocker &&
          !ticket.appConnector &&
          !ticket.liveConfirmation &&
          decisionEligible(ticket) &&
          ticket.questions.some(q => !q.answer) &&
          planUnchanged(job, ticket, project)
        ),
        decisions: groups.filter(g => g.targets.some(t => t.ticketId === ticket.id))
      };
    const recovered =
      ticket.reconciled?.revision === ticket.revision &&
      ticket.reconciled?.checkId &&
      ticket.reconciled.grantId === ticket.appConnector?.grantId;
    if (ticket.liveConfirmation || (ticket.appConnector && !recovered) || connectorBlocksWork(project, ticket))
      return row('held', 'Check the live confirmation or exact app permission.');

    if (provider === 'manual') return row('owner', 'Complete the manual phase.');
    const deps = dispatchBlockers(ticket, tickets, project);
    const holder = folderHolder(ticket, project, tickets, projects);
    if (deps.length || holder)
      return row('waiting', 'Waiting for ' + [...deps, ...(holder ? [holder] : [])].map(t => t.title).join(', ') + '.');
    if (retry) {
      plan.push([ticket.id, retry.runId, retry.sha, ...(retry.regressionUpdate ? [retry.regressionUpdate] : [])]);
      return {
        ...row(
          'held',
          retry.regressionUpdate
            ? 'Replay the failed check on the starting copy. If it already failed there, test the reviewed fix from PT-' +
                retry.regressionUpdate.fix.ticketId.slice(0, 5).toUpperCase() +
                ' and continue this step.'
            : retry.contractRecovery
              ? 'Peyton will compare the failing checks against earlier behaviour and try fixes in disposable copies. Confirmed assertions stay protected.'
              : retry.production
                ? 'Peyton will isolate the failing input on disposable copies. If confirmed, it will freeze the regression test and repair the production code.'
                : retry.assertion
                  ? 'The same test now fails at line ' +
                    retry.assertion.to +
                    ' after failing at line ' +
                    retry.assertion.from +
                    '. Peyton will replay both assertions on an isolated copy before attempting a repair.'
                  : retry.unitCorrection
                    ? 'Resume the saved step to fix the failed local check. The independent review budget stays reserved.'
                    : 'A previous mission referenced an older draft. Select this ticket alone for local testing to recheck the current checkpoint before editing.'
        ),
        resumeEligible: true,
        investigation: retry
      };
    }
    if (project.autonomy === 'L4' && ticket.condition === 'review_changes') {
      const held = heldVerification(ticket, store.where('runs', 'ticketId', ticket.id));
      if (held) return row('held', routeMessage(held));
    }
    if (job?.budgetHeld && planUnchanged(job, ticket, project)) {
      const reconciliation = reconciliationPlan(app, project, ticket, job);
      if (reconciliation) {
        const prior = previousCopy(store, reconciliation);
        const active = app.autopilot?.status(project.id);
        if (
          prior?.reviewRunId &&
          !(
            active?.status === 'running' &&
            active.reconciliation?.ticketId === ticket.id &&
            app.active?.has(active.runId)
          )
        ) {
          const proposed = copyRoute(store, project, ticket, prior);
          const evidence = evidencePlan(store, project, ticket, prior);
          if (evidence) {
            plan.push([ticket.id, evidence.key]);
            return {
              ...row(
                'ready',
                'Recheck saved evidence for Build ' +
                  evidence.build +
                  ' locally and move the verified copy to review. No worker or account access.'
              ),
              reconciliation,
              verificationOnly: true,
              evidence
            };
          }
          const correction = repairOffer(app, project, ticket, prior, proposed);
          if (correction) {
            plan.push([ticket.id, correction.key, correction.strategy, correction.provider, correction.resume ?? null]);
            return {
              ...row(
                'ready',
                correction.resume?.stalledRun
                  ? 'The last editor stopped before saving a change. Select this ticket alone with a fresh local budget to compare test environments and repair the last tested copy.'
                  : correction.resume?.failedCheck
                    ? 'Select this ticket alone with a local subscription budget. Peyton will correct the saved Git copy and retest. Further edits require measurable progress and enough budget for independent review.'
                    : correction.resume?.reviewedFix
                      ? 'Peyton can address ' +
                        correction.resume.count +
                        (correction.resume.count === 1 ? ' blocking finding' : ' blocking findings') +
                        ' on the reviewed Git copy, rerun local checks and request one fresh review. Select this ticket alone with a subscription budget.'
                      : correction.resume?.verifyOnly
                        ? 'Select this ticket alone for local testing. Peyton will rebuild the saved Git draft and request one independent review if checks pass. No implementation worker or account access.'
                        : correction.resume?.clean
                          ? 'Repeated source reads stopped the previous repair. Select this ticket alone with a fresh offline budget to implement from a clean Git copy and a local diagnosis.'
                          : correction.resume
                            ? 'Resume once with a fresh local subscription budget. Peyton reuses earlier source locations' +
                              (correction.resume.draft ? ' and restores the partial Git checkpoint.' : '.') +
                              ' Select this ticket alone.'
                            : 'Correct ' +
                              correction.missing.length +
                              ' missing permission checks in a separate Git copy, retest, and independently review once. Select alone with local testing and a subscription budget.'
              ),
              reconciliation,
              correction,
              verificationOnly: true
            };
          }
          if (proposed?.boundaryOnly)
            return {
              ...row('ready', 'Check the signed app and permission boundary offline. No live access.'),
              reconciliation,
              verificationOnly: true,
              boundaryOnly: true
            };
          if (proposed?.testingVersion) {
            plan.push([ticket.id, proposed.testingVersion, prior.boundary.key]);
            return {
              ...row(
                'ready',
                'Select alone to use saved access for one signed-in test attachment. Local-only mode skips this check.'
              ),
              reconciliation,
              verificationOnly: true,
              testingVersion: proposed.testingVersion
            };
          }
          if (proposed?.signing)
            return {
              ...row(
                'ready',
                'Rebuild the verified Git copy, sign with the approved project identity and run local checks. No account access.'
              ),
              reconciliation,
              verificationOnly: true,
              signingOnly: true
            };
          if (proposed && !proposed.checked)
            return {
              ...row('ready', 'Verify the saved build and host permissions locally. No worker or live access.'),
              reconciliation,
              verificationOnly: true
            };
          return row('held', proposed ? routeMessage(proposed.route) : prior.message);
        }
        return {
          ...row(
            'ready',
            prior
              ? 'Review the saved reconciled copy without rebuilding.'
              : 'Reconcile this working copy with reviewed changes and test locally before assigning another worker.'
          ),
          reconciliation
        };
      }
    }
    // A prior read-only investigation can guide a fresh, explicitly scoped
    // local build. Leave ordinary pauses and changed drafts on their own routes.
    if (
      (job?.budgetHeld || job?.explorationHeld) &&
      job.status === 'paused' &&
      job.waitingOn === 'external' &&
      !job.pauseRequested &&
      planUnchanged(job, ticket, project) &&
      !ticket.appConnector &&
      !ticket.recoveryGroup &&
      !ticket.riskFirst &&
      !meteredProviders.includes(provider) &&
      app.allowedProviders(project.workspace).includes(provider) &&
      stepIds(ticket, project.testProfile).length
    ) {
      const worker = store.where('runs', 'ticketId', ticket.id).at(-1);
      const saved = stoppedBuild(store, project, ticket, job, worker, true);
      if (saved && worker.provider === provider) {
        const proof = evidenceResume(store.where('runs', 'ticketId', ticket.id), worker);
        plan.push([ticket.id, saved.runId, saved.sha, ...(proof ? [proof] : [])]);
        return {
          ...row(
            'held',
            proof
              ? 'Recheck the saved evidence for ' +
                  proof.matched.map(c => c.id).join(', ') +
                  ' before assigning another worker.'
              : job.explorationHeld
                ? 'Exploration stopped without an edit. Select this ticket alone for local testing to reuse the saved source context.'
                : 'No edits were saved. Select this ticket alone with local testing and a fresh budget to use the previous investigation.'
          ),
          resumeEligible: true,
          investigation: proof ? { ...saved, evidenceResume: proof } : saved
        };
      }
    }
    if (job?.status === 'awaiting_approval') return row('owner', 'Review the paid phase estimate.');
    if (
      !resume &&
      job?.status === 'paused' &&
      !job.autopilotPaused &&
      job.reason !== planChangedReason &&
      !/^Blocked on Peyton:/.test(job.reason ?? '')
    )
      return row('held', job.reason || 'Review the queue hold.');
    const blocker = ticket.executionBlocker;
    if (blocker) {
      const reason = nativeObstacle(project, ticket);
      if (
        !blocker.runId ||
        blocker.revision !== ticket.revision ||
        blocker.phaseId !== phase.id ||
        job?.accessMode === 'read-only'
      )
        return row('held', 'Check the blocker against the current phase and access.');
      const copy = ticket.workCopy;
      const trial =
        project.autonomy === 'L4' &&
        project.isolation === 'ticket' &&
        copy?.status === 'active' &&
        copy.folder === project.path &&
        copy.path &&
        copy.path !== project.path &&
        job?.status === 'paused' &&
        job.accessMode === 'inherit' &&
        !phase.checksPending &&
        !phase.reviewPending;
      const investigation = investigations.find(i => i.ticketId === ticket.id);
      if (investigation?.automated)
        return {
          ...row('held', 'Run a local blocker investigation. ' + investigation.checks.join(' · ')),
          preflightOnly: Boolean(trial)
        };
      if (reason) {
        const recordings = trial ? matchingClips(ticket, app.store.all('local_settings')).map(c => c.build) : [];
        return {
          ...row(
            'held',
            recordings.length ? 'Validate saved recordings for review · builds ' + recordings.join(', ') : reason
          ),
          recordings,
          replan: trial && !recordings.length ? desktopReplan(ticket, project) : null,
          preflightOnly: Boolean(trial && reason === desktopObstacle(nativeRequest(blocker), project.testProfile))
        };
      }
      if (replan && trial && provider && !app.allowedProviders(project.workspace).includes(provider))
        return row('held', 'Choose a worker allowed in this space.');
      if (replan && trial && meteredProviders.includes(provider))
        return row('owner', 'Approve the paid phase estimate before dispatch.');
      if (replan && trial)
        return {
          ...row('held', 'Replan the failed check in this copy. This uses the single repair allowance.'),
          replan,
          resumeEligible: true
        };
      if (resume === 'scopeRetry' && trial)
        return {
          ...row('recovery', 'Recheck the saved build using the original local worker permissions.', true),
          scopeRetry: true
        };
      if (resume && (!trial || !selected?.has(ticket.id)))
        return {
          ...row(
            'held',
            'Resume this hold only when explicitly selected for local recovery.',
            Boolean(
              trial &&
              (nativeRequest(blocker).historical || nativeRequest(blocker).referenceBuild) &&
              job.waitingOn === 'failure'
            )
          ),
          resumeEligible: Boolean(trial)
        };
      return row(
        'recovery',
        'Check saved evidence or run local native verification. ' + nativeRequest(blocker).files.join(', '),
        Boolean(trial)
      );
    }
    if (
      local &&
      (job?.accessMode === 'read-only' ||
        project.folderAccess?.mode !== 'read-write' ||
        project.folderAccess.path !== project.path)
    )
      return row('owner', 'Approve folder access for verification outputs.');
    if (
      !verificationPhase(project, phase, ticket) &&
      provider &&
      !app.allowedProviders(project.workspace).includes(provider)
    )
      return row('held', 'Choose a worker allowed in this space.');
    if (meteredProviders.includes(provider)) return row('owner', 'Approve the paid phase estimate before dispatch.');
    if (
      ticket.condition === 'review_changes' &&
      ticket.recoveryGroup &&
      (!job || planUnchanged(job, ticket, project))
    ) {
      const plan = reviewedPlan(ticket, phase.id, store.where('runs', 'ticketId', ticket.id));
      if (plan)
        return {
          ...row(
            'ready',
            'Recheck review findings (' +
              plan.openFindings +
              '), preserve ' +
              plan.preserve.length +
              ' passing checks and review the correction.'
          ),
          incremental: plan
        };
    }
    if (ticket.condition === 'checks_failed' && ticket.recoveryGroup && (!job || planUnchanged(job, ticket, project))) {
      const plan = incrementalPlan(ticket, phase.id, store.where('runs', 'ticketId', ticket.id));
      if (plan)
        return {
          ...row(
            'ready',
            'Incremental repair · ' +
              plan.fixed +
              ' of ' +
              plan.total +
              ' fixed. Replay ' +
              plan.remaining.length +
              ' remaining and preserve ' +
              plan.preserve.length +
              ' passing checks.'
          ),
          incremental: plan
        };
    }
    return row('ready', phase.name + (job && !planUnchanged(job, ticket, project) ? ' · Review changed plan' : ''));
  });
  return { rows, plan, investigations, paused: queue.preferences().paused, busy: app.hasActive() };
}

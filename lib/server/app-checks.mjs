import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  connectorPolicy,
  connectorPermission,
  connectorGrant,
  connectorSnapshot,
  createAppConnectorManager
} from '../app-connector.mjs';
import {
  legacyAttachmentSource,
  saveAsPermission,
  saveAsConnectorPolicy,
  attachmentRetryPermission
} from '../app-connector.mjs';
import { grantPermission, permissionAdministrationQuestion } from '../project-permissions.mjs';
import { now, fail } from '../store.mjs';
import { capabilityRecoveryKey } from '../verification.mjs';
import { ticketView } from '../ticket-folder.mjs';
import { dispatchBlockers } from '../autonomy.mjs';
import { reviewUnresolved } from '../ticket-state.mjs';
import { planUnchanged } from '../queue.mjs';
import { missionBudgetAllows } from '../mission-budget.mjs';
import { isWorkBusy } from '../work-busy.mjs';

// Only Peyton's native runner owns this channel. Workers and browsers cannot
// supply commands, paths, message identifiers or arbitrary connector operations.
/** @param {any} app
 * @param {{snapshot?: typeof connectorSnapshot, transport?: Partial<Parameters<typeof createAppConnectorManager>[0]>}} options */
export function createAppChecks(app, options = {}) {
  const { store } = app;
  const requests = new WeakSet();
  const read = key => {
    try {
      return store.get('local_settings', key);
    } catch {
      return null;
    }
  };
  for (const ticket of store.all('tickets')) {
    if (
      ticket.appConnector?.status === 'running' &&
      !store.where('runs', 'ticketId', ticket.id).some(run => run.status === 'running' && run.appConnector)
    )
      store.put('tickets', {
        ...ticket,
        appConnector: {
          ...ticket.appConnector,
          status: 'failed',
          detail: 'The app check was interrupted. An attempted operation will not be repeated automatically.',
          updatedAt: now()
        },
        updatedAt: now()
      });
  }
  // A separately requested retry has its own one-operation allowance. Never
  // reset or hide the consumed source allowance during a target correction.
  const usageKey = grant => `app-check:${grant.retryOf ? grant.id : (grant.appConnector?.sourceGrantId ?? grant.id)}`;
  const records = ticketId => {
    const ticket = store.get('tickets', ticketId);
    return { ticket, project: store.get('projects', ticket.projectId) };
  };
  const snapshot = (project, ticket, flow = 'background') =>
    (options.snapshot ?? connectorSnapshot)({
      dataDir: app.dataDir,
      project,
      ticket,
      runs: store.where('runs', 'ticketId', ticket.id),
      flow
    });
  async function authorize(ticketId) {
    const { project, ticket } = records(ticketId),
      grant = connectorGrant(project, ticket);
    if (!grant || ticket.appConnector?.grantId !== grant.id || ticket.appConnector.revision !== ticket.revision)
      throw fail('This app check needs a current owner-approved scope.', 403);
    const used = read(usageKey(grant));
    const activeRun = store
      .where('runs', 'ticketId', ticketId)
      .find(run => run.status === 'running' && run.appConnector?.grantId === grant.id);
    if (used?.operationId && used.operationId !== activeRun?.id)
      throw fail(
        'This permission’s operation was already attempted. Peyton will not repeat an uncertain download.',
        409
      );
    return { project, ticket, grant, snapshot: await snapshot(project, ticket, grant.appConnector?.flow) };
  }
  const manager = createAppConnectorManager({
    ...options.transport,
    authorize,
    changed: () => app.kickDecisionReviews?.(),
    launched: authority => {
      const key = `app-connect:${authority.grant.id}:${authority.snapshot.identity.sha256}`,
        previous = read(key);
      if ((previous?.attempts ?? 0) >= 2)
        throw fail('Two connection attempts failed. Review the saved blocker before retrying.', 409);
      store.put('local_settings', { id: key, attempts: (previous?.attempts ?? 0) + 1, at: now() });
    }
  });
  async function preview(ticketId, saveAs = false) {
    const { project, ticket } = records(ticketId),
      source = saveAs ? legacyAttachmentSource(project, ticket) : null;
    if (saveAs && !source) throw fail('There is no supported active owner-selected attachment grant to reuse.', 409);
    if (source && read(usageKey(source))?.operationId)
      throw fail('The existing permission’s operation was already attempted. A target update cannot reset it.', 409);
    const policy = source ? saveAsConnectorPolicy(project, ticket.id, source.id) : connectorPolicy(project, ticket.id),
      permission = source ? saveAsPermission(source) : connectorPermission,
      build = await snapshot(project, ticket, saveAs ? 'save-as' : 'background');
    const mission = source ? app.autopilot?.status(project.id) : null;
    const checkOnly = Boolean(
      source && mission && (mission.status === 'stopped' || !missionBudgetAllows(mission, store.all('runs')))
    );
    const payload = {
      project: project.id,
      projectPath: project.path,
      ticketId,
      revision: ticket.revision,
      policy,
      ...(source ? { sourcePermission: source, permission, projectUpdatedAt: project.updatedAt } : {}),
      ...(source
        ? {
            checkOnly,
            mission: mission
              ? {
                  runId: mission.runId,
                  startedAt: mission.startedAt,
                  limits: mission.limits,
                  status: mission.status,
                  stoppedAt: mission.stoppedAt
                }
              : null
          }
        : {}),
      appHash: build.identity.sha256,
      source: build.source,
      targets: build.targets,
      updatedAt: ticket.updatedAt
    };
    return {
      signature: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
      permission,
      policy,
      checkOnly,
      ...(source
        ? {
            sourcePermission: source,
            changes: [
              'Use the current validated signed app instead of the older pinned build.',
              'Use the owner-selected newest already-read test Inbox message and ticket folder.'
            ]
          }
        : {}),
      build: {
        version: build.identity.version,
        build: build.identity.build,
        sha256: build.identity.sha256,
        path: build.bundle
      },
      alreadyApproved: Boolean(connectorGrant(project, ticket))
    };
  }
  // Approval can arrive during an unrelated run. Only this ticket must be idle;
  // asynchronous preparation is checked again before the atomic grant write.
  async function approve(ticketId, input) {
    if (input.approve !== true) throw fail('Review and explicitly approve this scope.', 403);
    if (input.mode !== undefined && input.mode !== 'save-as') throw fail('Unknown app check flow.', 400);
    if (app.maintenance || app.findRun(ticketId) || app.startingRun?.ticketId === ticketId)
      throw fail('Wait for this ticket’s active work before changing its app permission.', 409);
    const { project, ticket } = records(ticketId),
      saveAs = input.mode === 'save-as',
      current = await preview(ticketId, saveAs);
    if (saveAs && (input.selector !== 'read-peyton-test' || input.destination !== 'ticket-root'))
      throw fail('Explicitly select the newest already-read test message and ticket folder.', 400);
    if (saveAs && Boolean(input.checkOnly) !== current.checkOnly)
      throw fail('The stopped mission must remain stopped. Review the bounded native-check option.', 409);
    if (input.signature !== current.signature) throw fail('The app or ticket changed. Review the scope again.', 409);
    if (current.alreadyApproved) throw fail('This connector scope is already approved.', 409);
    if (
      app.maintenance ||
      app.findRun(ticketId) ||
      app.startingRun?.ticketId === ticketId ||
      JSON.stringify(records(ticketId)) !== JSON.stringify({ ticket, project })
    )
      throw fail('The ticket changed during approval. Review again.', 409);
    if (
      ticket.status === 'done' ||
      ticket.liveConfirmation ||
      ticket.phases.find(p => p.status !== 'completed')?.assignment?.provider === 'manual'
    )
      throw fail('This ticket is waiting for its existing owner gate.', 409);
    // Replace only a permission-only technical proposal, never a product change
    // or a genuine unanswered question. Preserve the old proposal in history.
    const unresolved = (ticket.decisionReviews ?? []).filter(review =>
      ['pending', 'running', 'ready', 'awaiting_provider', 'failed', 'interrupted'].includes(review.status)
    );
    if (
      unresolved.some(
        review =>
          review.status !== 'ready' ||
          review.proposal?.action !== 'authorize' ||
          review.proposal?.permissionRequest?.capability !== 'authenticated-testing' ||
          review.proposal?.questions?.length
      )
    )
      throw fail('Resolve the ticket’s other assessment before approving this app check.', 409);
    if (ticket.questions.some(q => !q.answer && !permissionAdministrationQuestion(q.question)))
      throw fail('Answer the ticket’s outstanding question first.', 409);
    const source = current.sourcePermission;
    const permissions = (project.permissions ?? []).map(grant =>
      source?.id === grant.id
        ? {
            ...grant,
            status: 'revoked',
            revokedAt: now(),
            revokedBy: 'owner',
            reason: 'Owner approved the corrected app target for the same attachment actions.'
          }
        : grant
    );
    const grant = {
      ...grantPermission({ ...project, permissions }, { ...current.permission, approve: true }),
      appConnector: current.policy,
      sourceTicketId: ticketId,
      approvedVia: 'app_connector',
      ...(source ? { sourcePermissionId: source.id } : {})
    };
    store.atomic(() => {
      const updated = store.put('projects', {
        ...project,
        permissions: [...permissions, grant],
        updatedAt: now()
      });
      app.queue.onPermissionAdded(project, updated);
      for (const review of unresolved)
        Object.assign(review, {
          status: 'applied',
          resolution: 'approve',
          appliedAt: now(),
          approvedPermissionId: grant.id,
          appliedBy: 'owner',
          feedback: 'Replaced by the explicitly approved scoped app connector.'
        });
      for (const question of ticket.questions.filter(q => !q.answer && permissionAdministrationQuestion(q.question)))
        Object.assign(question, {
          answer: 'The owner approved the scoped app connector. See the saved project permission.',
          answeredAt: now()
        });
      store.put('tickets', {
        ...ticket,
        appConnector: {
          grantId: grant.id,
          revision: ticket.revision,
          status: 'queued',
          ...(current.checkOnly ? { checkOnly: true } : {}),
          updatedAt: now()
        },
        updatedAt: now()
      });
      // Save permission and continuation in one transaction. A queue capacity
      // or plan error must not strand a grant whose operation cannot start.
      const queued = app.queue.continueAfterDecision(ticketId, null);
      if (!queued) throw fail('This ticket has no pending work for the app check.', 409);
      const mission = app.autopilot?.status(project.id);
      store.put('queue', {
        ...queued,
        appConnectorGrantId: grant.id,
        ...(current.checkOnly ? { appConnectorOnly: true } : {}),
        ...(mission
          ? {
              appConnectorMission: {
                runId: mission.runId,
                startedAt: mission.startedAt,
                limits: mission.limits,
                ticketIds: mission.ticketIds
              }
            }
          : {}),
        updatedAt: now()
      });
    });
    app.kickDecisionReviews();
    return store.get('tickets', ticketId);
  }
  async function retryPreview(ticketId) {
    const { project, ticket } = records(ticketId),
      grant = connectorGrant(project, ticket);
    const used = grant && read(usageKey(grant));
    const run = used?.operationId && store.where('runs', 'ticketId', ticketId).find(r => r.id === used.operationId);
    if (
      !grant ||
      grant.retryAfterGrantId ||
      grant.retryReason === 'app-failure' ||
      grant.appConnector?.flow !== 'save-as' ||
      ticket.appConnector?.grantId !== grant.id ||
      ticket.appConnector.revision !== ticket.revision ||
      ticket.appConnector.status !== 'failed' ||
      ![
        'The app could not complete the check (no-test-message). No automatic repeat.',
        'The app could not complete the check (failed). No automatic repeat.'
      ].includes(ticket.appConnector.detail) ||
      run?.status !== 'failed' ||
      run.revision !== ticket.revision ||
      run.appConnector?.grantId !== grant.id ||
      !run.report?.checks?.some(c => c.kind === 'app-connector' && c.passed === false && c.fileAppeared === false)
    )
      throw fail(
        'Only a confirmed failed app receipt supports this bounded explicit retry. Interrupted operations cannot be repeated.',
        409
      );
    const source = project.permissions.find(g => g.id === grant.sourcePermissionId);
    const build = await snapshot(project, ticket, 'save-as');
    try {
      await lstat(join(build.root, `attachment-${run.id}.bin`));
      throw fail('The previous check has output. This retry cannot repeat a possible save.', 409);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const reason = ticket.appConnector.detail.includes('(failed)') ? 'app-failure' : undefined;
    if (grant.retryOf && reason !== 'app-failure')
      throw fail('Only one follow-up to a confirmed app failure is supported.', 409);
    const permission = attachmentRetryPermission(source, reason);
    const signature = createHash('sha256')
      .update(
        JSON.stringify({
          project,
          ticket,
          run,
          used,
          source: build.source,
          targets: build.targets,
          appHash: build.identity.sha256
        })
      )
      .digest('hex');
    return {
      signature,
      permission,
      grantId: grant.id,
      failedRunId: run.id,
      ...(reason ? { reason } : {}),
      build: {
        version: build.identity.version,
        build: build.identity.build,
        sha256: build.identity.sha256,
        path: build.bundle
      }
    };
  }
  async function retry(ticketId, input) {
    if (input.approve !== true) throw fail('Explicitly request one additional native check.', 403);
    const { project, ticket } = records(ticketId),
      current = await retryPreview(ticketId);
    if (JSON.stringify(records(ticketId)) !== JSON.stringify({ ticket, project }))
      throw fail('The ticket changed while preparing its retry.', 409);
    if (input.signature !== current.signature) throw fail('The retry evidence changed. Review it again.', 409);
    if (
      app.maintenance ||
      app.findRun(ticketId) ||
      app.startingRun?.ticketId === ticketId ||
      ticket.status === 'done' ||
      ticket.liveConfirmation ||
      ticket.questions.some(q => !q.answer) ||
      reviewUnresolved(ticket) ||
      dispatchBlockers(ticket, store.all('tickets'), project).length ||
      ticket.phases.find(p => p.status !== 'completed')?.assignment?.provider === 'manual'
    )
      throw fail('Resolve the ticket’s existing work or owner gate before requesting its retry.', 409);
    const previous = connectorGrant(project, ticket);
    const permissions = project.permissions.map(g =>
      g.id === previous.id
        ? {
            ...g,
            status: 'revoked',
            revokedAt: now(),
            revokedBy: 'owner',
            reason: 'Replaced by one explicitly requested bounded native retry; previous usage remains recorded.'
          }
        : g
    );
    const grant = {
      ...grantPermission({ ...project, permissions }, { ...current.permission, approve: true }),
      appConnector: previous.appConnector,
      sourcePermissionId: previous.sourcePermissionId,
      sourceTicketId: ticketId,
      approvedVia: 'app_connector_retry',
      retryOf: previous.retryOf ?? previous.id,
      ...(previous.retryOf ? { retryAfterGrantId: previous.id } : {}),
      ...(current.reason ? { retryReason: current.reason } : {}),
      retryRunId: current.failedRunId
    };
    store.atomic(() => {
      const updated = store.put('projects', { ...project, permissions: [...permissions, grant], updatedAt: now() });
      app.queue.onPermissionAdded(project, updated);
      store.put('tickets', {
        ...ticket,
        appConnector: {
          grantId: grant.id,
          revision: ticket.revision,
          status: 'queued',
          checkOnly: true,
          updatedAt: now()
        },
        updatedAt: now()
      });
      const queued = app.queue.continueAfterDecision(ticketId, null);
      if (!queued) throw fail('This ticket has no pending work for the app check.', 409);
      store.put('queue', { ...queued, appConnectorGrantId: grant.id, appConnectorOnly: true, updatedAt: now() });
    });
    app.kickDecisionReviews();
    return store.get('tickets', ticketId);
  }
  function update(ticketId, status, detail = '') {
    const ticket = store.get('tickets', ticketId);
    if (ticket.appConnector?.status === status && ticket.appConnector.detail === detail) return;
    store.put('tickets', {
      ...ticket,
      appConnector: { ...ticket.appConnector, status, detail, updatedAt: now() },
      updatedAt: now()
    });
  }
  async function pump() {
    if (app.queue.preferences().paused) return false;
    for (let ticket of store.all('tickets')) {
      // Reconstruct the local execution binding from an existing exact grant.
      // No project authority, queue plan, pause or mission allowance is changed.
      if (!ticket.appConnector && ticket.executionBlocker?.owner === 'peyton' && app.queue.current(ticket.id)) {
        const grant = connectorGrant(store.get('projects', ticket.projectId), ticket);
        if (grant && ticket.status !== 'done') {
          ticket = store.put('tickets', {
            ...ticket,
            appConnector: { grantId: grant.id, revision: ticket.revision, status: 'queued', updatedAt: now() },
            updatedAt: now()
          });
        }
      }
      if (!['queued', 'connecting', 'needs-sign-in', 'ready'].includes(ticket.appConnector?.status)) continue;
      const project = store.get('projects', ticket.projectId);
      const job = app.queue.current(ticket.id),
        grant = connectorGrant(project, ticket);
      // An explicitly requested single native check is not a renewed AI mission.
      // Its queue entry is held before/after the operation; no worker can start.
      const checkOnly =
        ticket.appConnector.checkOnly === true &&
        job?.appConnectorOnly === true &&
        job.appConnectorGrantId === grant?.id &&
        grant?.appConnector?.flow === 'save-as';
      app.autopilot?.check(project.id);
      const mission = app.autopilot?.status(project.id);
      if (!checkOnly && mission && !missionBudgetAllows(mission, store.all('runs'))) continue;
      if (!checkOnly && mission?.status === 'stopped' && mission.stopKind !== 'waiting') {
        const grant = connectorGrant(project, ticket);
        if (
          !grant ||
          !mission.stoppedAt ||
          grant.approvedAt <= mission.stoppedAt ||
          /^(Stopped by you\.|The .* cap was reached)/.test(mission.stopReason ?? '')
        )
          continue;
      }
      if (
        !job ||
        job.pauseRequested ||
        job.accessMode === 'read-only' ||
        !planUnchanged(job, ticket, project) ||
        (job.status === 'paused' && !/^(Blocked on Peyton:|Peyton restarted\.)/.test(job.reason ?? ''))
      )
        continue;
      if (
        ticket.status === 'done' ||
        ticket.questions.some(q => !q.answer) ||
        reviewUnresolved(ticket) ||
        ticket.liveConfirmation ||
        dispatchBlockers(ticket, store.all('tickets'), project).length ||
        ticket.phases.find(p => p.status !== 'completed')?.assignment?.provider === 'manual'
      )
        continue;
      try {
        const authority = await authorize(ticket.id);
        if (read(usageKey(authority.grant))?.operationId) {
          update(ticket.id, 'failed', 'The previous operation was interrupted. It will not be repeated automatically.');
          continue;
        }
        const session = await manager.prepare(ticket.id);
        update(ticket.id, session.closed ? 'connecting' : session.state);
        if (session.state !== 'ready') continue;
        const fresh = store.get('tickets', ticket.id),
          currentJob = app.queue.current(ticket.id);
        const base = await capabilityRecoveryKey(ticketView(project, fresh), fresh);
        const key = base ? `${base}:app:${authority.grant.id}:${authority.snapshot.identity.sha256}` : null;
        requests.add(authority);
        const run = await app.startVerification({
          ticketId: ticket.id,
          queueId: currentJob.id,
          queueVersion: currentJob.updatedAt,
          appConnector: authority,
          ...(fresh.executionBlocker ? { recoveryOf: fresh.executionBlocker.runId, recoveryKey: key } : {})
        });
        store.put('queue', {
          ...store.get('queue', currentJob.id),
          status: 'running',
          activeRunId: run.id,
          runIds: [...currentJob.runIds, run.id],
          reason: 'Peyton is checking the approved signed-in app.',
          updatedAt: now()
        });
        update(ticket.id, 'running');
        return true;
      } catch (error) {
        if (isWorkBusy(error)) return false;
        manager.revoke(project.id, ticket.appConnector.grantId);
        update(ticket.id, 'failed', String(error.message).slice(0, 500));
      }
    }
    return false;
  }
  async function runCheck({ run, project, ticket, signal }) {
    const before = await authorize(ticket.id),
      baseline = before.snapshot.baseline;
    let receipt;
    try {
      receipt = await manager.execute(ticket.id, run.id, {
        signal,
        onSent: () => store.put('local_settings', { id: usageKey(before.grant), operationId: run.id, at: now() })
      });
      const after = await authorize(ticket.id);
      if (
        signal.aborted ||
        after.grant.id !== before.grant.id ||
        after.ticket.revision !== ticket.revision ||
        after.snapshot.source !== before.snapshot.source ||
        after.snapshot.targets !== before.snapshot.targets ||
        after.ticket.questions.some(q => !q.answer) ||
        reviewUnresolved(after.ticket)
      )
        throw fail('Scope or source changed during the app check. No pass was recorded.', 409);
      const saveAs = before.grant.appConnector?.flow === 'save-as';
      const check = saveAs
        ? {
            kind: 'app-connector',
            name: 'Approved app Save As attachment check',
            passed: receipt.passed,
            fileAppeared: receipt.passed,
            appVersion: before.snapshot.identity.version,
            appBuild: before.snapshot.identity.build
          }
        : {
            kind: 'app-connector',
            name: 'Approved signed-in app attachment check',
            passed: receipt.passed,
            code: receipt.code,
            bytes: receipt.bytes,
            sha256: receipt.sha256,
            readPreserved: receipt.readPreserved,
            labelsPreserved: receipt.labelsPreserved,
            starsPreserved: receipt.starsPreserved
          };
      update(
        ticket.id,
        receipt.passed ? 'passed' : 'failed',
        receipt.passed
          ? 'One attachment saved and independently hash-checked; mailbox preservation reported by the app.'
          : `The app could not complete the check (${receipt.code}). No automatic repeat.`
      );
      return {
        report: {
          ...structuredClone(baseline.report),
          passed: receipt.passed,
          checks: [...baseline.report.checks, check],
          limitations: [
            ...(baseline.report.limitations ?? []),
            saveAs
              ? 'The signed app ran its Save As action using the owner’s already-selected message rule and destination. The OS folder chooser was not operated again. Peyton independently verified the saved file in memory; no attachment contents, filenames or file hashes are retained in this report. Final ticket acceptance remains with the owner.'
              : 'The live connector exercises the app’s attachment backend and shared file writer. It does not independently operate or verify the macOS Save dialog. Final ticket acceptance remains with the owner.'
          ]
        },
        artifacts: []
      };
    } catch (error) {
      update(ticket.id, 'failed', 'The app check stopped. An attempted operation will not be repeated automatically.');
      throw error;
    }
  }
  return {
    appChecks: {
      preview,
      approve,
      retryPreview,
      retry,
      pump,
      runCheck,
      manager,
      authorize,
      isRequest: value => requests.has(value)
    }
  };
}

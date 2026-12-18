import { assertQualityGate } from '../../quality.mjs';
import { checkIntegration } from '../../integration.mjs';
import { ticketView, hasWorkspace, acceptWithCopy } from '../../ticket-folder.mjs';
import { stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowState } from '../../ai-efficiency.mjs';
import { stampVerification, decisionContinues } from '../../autonomy.mjs';
import { decisionSignature, validateDecision, recordChange, prepareDecision } from '../../decision-review.mjs';
import { assertLiveConfirmed } from '../../live-confirmation.mjs';
import { assertUnblocked } from '../../planning.mjs';
import {
  permissionAdministrationQuestion,
  grantPermission,
  grantFileRead,
  activePermissions,
  coveringPermission
} from '../../project-permissions.mjs';
import { checkOwnerFile } from '../../owner-files.mjs';
import { ownerFileRequest, pendingOwnerFile } from '../../../public/owner-file.js';
import { fail, choice, text, now, id } from '../../store.mjs';
import { selectedScreenshots } from '../../ticket-images.mjs';
import { ticketBaseline, reviewUnresolved } from '../../ticket-state.mjs';
import { evidenceFingerprint } from '../../verification.mjs';
import { validateResult } from '../../workers.mjs';
import { NEXT } from './next.mjs';

// Decision reviews, saved-evidence recovery and deliverable review.
// Returns NEXT when no route in this group matches.
export function createDecisionsRoutes(app) {
  const {
    store,
    findRun,
    knowledgeFor,
    assertStablePrerequisite,
    normalizePhases,
    allowedProviders,
    hasActive,
    dataDir
  } = app;
  // The decision pump applies low-risk reviews at autopilot levels through the
  // same checks as the owner's Approve button.
  app.resolveDecisionReview = (ticketId, reviewId, body) =>
    decisionsRoutes('POST', `/api/tickets/${ticketId}/decision-reviews/${reviewId}/resolve`, body);
  return decisionsRoutes;
  async function decisionsRoutes(method, path, body) {
    // Ticket guidance: ask for it, apply one proposed action (only ever the owner's click), or dismiss it.
    const guidanceAsk = path.match(/^\/api\/tickets\/([^/]+)\/guidance$/);
    if (method === 'POST' && guidanceAsk) return app.askGuidance(guidanceAsk[1]);
    const guidanceApply = path.match(/^\/api\/tickets\/([^/]+)\/guidance\/([^/]+)\/apply$/);
    if (method === 'POST' && guidanceApply) return app.applyGuidance(guidanceApply[1], guidanceApply[2], body.index);
    const guidanceDismiss = path.match(/^\/api\/tickets\/([^/]+)\/guidance\/([^/]+)\/dismiss$/);
    if (method === 'POST' && guidanceDismiss) return app.dismissGuidance(guidanceDismiss[1], guidanceDismiss[2]);
    const decisionResolve = path.match(/^\/api\/tickets\/([^/]+)\/decision-reviews\/([^/]+)\/resolve$/);
    if (method === 'POST' && decisionResolve) {
      // A request to read one owner-supplied file is saved as a strict read-only
      // grant for exactly that file. Check the file itself before the transaction.
      let ownerFile = null;
      if (body.resolution === 'approve') {
        const ticket = store.get('tickets', decisionResolve[1]),
          pending = pendingOwnerFile(ticket);
        if (
          body.ownerFile !== undefined &&
          (!pending || pending.reviewId !== decisionResolve[2] || body.ownerFile !== pending.path)
        )
          throw fail('This file request is no longer current. Refresh the ticket.', 409);
        if (pending?.reviewId === decisionResolve[2])
          ownerFile = await checkOwnerFile(pending.path, app.ownerFileOptions);
      }
      return store.atomic(() => {
        const ticket = store.get('tickets', decisionResolve[1]);
        if (findRun(ticket.id)) throw fail('Wait for this ticket’s active run before applying a decision review.', 409);
        const review = ticket.decisionReviews?.find(review => review.id === decisionResolve[2]);
        if (
          !review ||
          !['ready', 'pending', 'failed', 'awaiting_provider', 'interrupted'].includes(review.status) ||
          review.version !== ticket.changeVersion
        )
          throw fail('This assessment is no longer current. Refresh the ticket.', 409);
        const resolution = choice(body.resolution, ['approve', 'dismiss'], 'review resolution');
        const project = store.get('projects', ticket.projectId);
        const feedback = text(body.feedback ?? '', 'Decision review feedback', 10000);
        let answeredClarifications = false;
        if (
          body.clarificationAnswers !== undefined &&
          (resolution !== 'approve' ||
            review.proposal?.action !== 'clarify' ||
            !Array.isArray(body.clarificationAnswers) ||
            body.clarificationAnswers.length !== review.proposal.questions.length ||
            body.clarificationAnswers.some(
              answer => typeof answer !== 'string' || !answer.trim() || answer.length > 10000
            ))
        )
          throw fail('Provide an answer for each proposed question.');
        if (resolution === 'approve') {
          if (body.automatic === true && !app.canApplyDecisionAutomatically(ticket, review))
            throw fail('This decision needs the owner or the mission was stopped.', 409);
          if (
            review.status !== 'ready' ||
            review.signature !==
              decisionSignature(
                ticket,
                project,
                review.localAssessment ? null : knowledgeFor(project, ticket).context.digest
              )
          )
            throw fail('The ticket, evidence or project context changed. Request a fresh review.', 409);
          const proposal = validateDecision(review.proposal);
          if (
            ticket.liveConfirmation &&
            ['awaiting_confirmation', 'artifact_unavailable'].includes(ticket.liveConfirmation.status) &&
            ['resume', 'reopen', 'revise', 'ready_for_review', 'authorize'].includes(proposal.action)
          )
            throw fail('Record the live build confirmation first; passing mocks cannot clear this gate.', 409);
          assertStablePrerequisite(ticket);
          const sourceRun = review.runId ? store.get('runs', review.runId) : null;
          const sources = sourceRun?.context?.projectKnowledge?.documents ?? [];
          for (const answer of proposal.questionAnswers ?? []) {
            const question = ticket.questions.find(question => question.id === answer.questionId && !question.answer);
            const citations = answer.sourceIds.map(id => sources.find(source => source.sourceId === id));
            if (
              !question ||
              citations.some(
                source =>
                  !source ||
                  (source.kind === 'user_decision' && !['applied', 'not_assessed'].includes(source.assessment))
              )
            )
              throw fail(
                'A proposed answer or its project sources are no longer valid. Request a fresh assessment.',
                409
              );
            question.answer = text(answer.answer, 'Source-linked answer', 8000, true);
            question.answeredAt = now();
            question.answerOrigin = 'project_context';
            question.answerReviewId = review.id;
            question.answerSources = citations.map(source => ({
              sourceId: source.sourceId,
              ticketId: source.sourceTicketId,
              ref: source.ref
            }));
            ticket.changeLog.push({
              id: id(),
              kind: 'answer',
              actor: 'project_context',
              questionId: question.id,
              text: question.answer,
              previousText: '',
              sources: question.answerSources,
              at: now(),
              version: ticket.changeVersion
            });
          }
          if (proposal.questionAnswers?.length && ticket.condition === 'needs_input')
            ticket.condition = ticket.questions.some(q => !q.answer) ? 'needs_input' : '';
          if (proposal.action === 'resume' && ticket.questions.some(q => !q.answer))
            throw fail('Answer the remaining questions before resuming.');
          if (proposal.action === 'reopen' || (proposal.action === 'authorize' && proposal.phaseId)) {
            const index = ticket.phases.findIndex(
              phase => phase.id === proposal.phaseId && phase.status === 'completed'
            );
            if (index < 0) throw fail('The proposed completed phase is no longer available to reopen.');
            for (const phase of ticket.phases.slice(index)) {
              phase.status = 'pending';
              phase.evidence = '';
            }
            if (ticket.liveConfirmation) ticket.liveConfirmation.status = 'awaiting_build';
            ticket.status = 'ready';
            ticket.condition = 'changes_requested';
          }
          if (proposal.action === 'revise') {
            ticket.revisionHistory = [...(ticket.revisionHistory ?? []), ticketBaseline(ticket, now(), review.runId)];
            ticket.title = text(proposal.revision.title, 'Title', 200, true);
            ticket.requirements = text(proposal.revision.requirements, 'Requirements');
            ticket.acceptance = text(proposal.revision.acceptance, 'Acceptance');
            ticket.phases = normalizePhases(proposal.revision.phases);
            ticket.revision++;
            if (ticket.liveConfirmation) ticket.liveConfirmation.status = 'awaiting_build';
            // A ticket the owner already queued goes back on the queue with the approved plan (Gmail L48);
            // one that was never queued waits in the Inbox for its first Start.
            ticket.status = app.queue.current(ticket.id) ? 'ready' : 'inbox';
            ticket.condition = '';
          }
          if (proposal.action === 'follow_up') {
            review.createdTicketIds = proposal.tickets.map(draft => {
              const followUp = store.newTicket(project, {
                ...draft,
                provider: allowedProviders(ticket.workspace).includes(ticket.provider) ? ticket.provider : null
              });
              return store.put('tickets', { ...followUp, originTicketId: ticket.id, originReviewId: review.id }).id;
            });
          }
          if (proposal.action === 'ready_for_review') {
            assertLiveConfirmed(ticket, ticketView(store.get('projects', ticket.projectId), ticket));
            assertUnblocked(ticket, store.all('tickets'));
            if (!ticket.phases.every(phase => phase.status === 'completed') || ticket.questions.some(q => !q.answer))
              throw fail('Complete every phase and resolve questions before final review.');
            ticket.status = 'review';
            ticket.condition = '';
          }
          if (proposal.action === 'authorize') {
            if (app.maintenance) throw fail('Wait for the workspace operation before approving project access.', 409);
            if (ticket.status === 'done' || !ticket.phases.some(p => p.status !== 'completed'))
              throw fail('Peyton must identify which completed phase needs more work. Request a fresh review.', 409);
            if (ticket.questions.some(q => !q.answer && !permissionAdministrationQuestion(q.question)))
              throw fail('Answer the remaining questions before approving and starting work.');
            const file = ownerFileRequest(proposal.permissionRequest);
            if (file && ownerFile?.path !== file.path)
              throw fail('This file request changed. Refresh the ticket.', 409);
            if (
              file &&
              hasActive() &&
              activePermissions(project).some(g => g.capability === 'file-read' && g.resource === file.path)
            )
              throw fail('Wait for active work before replacing an existing file permission.', 409);
            const previousProject = structuredClone(project);
            const existing = !file && coveringPermission(project, proposal.permissionRequest);
            const permission =
              existing ||
              (file
                ? grantFileRead(project, ownerFile, { ticketId: ticket.id, reviewId: review.id })
                : grantPermission(project, { ...proposal.permissionRequest, approve: true }));
            if (!existing) {
              permission.sourceTicketId = ticket.id;
              permission.sourceReviewId = review.id;
            }
            // Recorded on the ticket without starting a new review: the approval itself is the decision.
            if (file)
              ticket.changeLog.push({
                id: id(),
                kind: 'decision',
                actor: 'owner_file_access',
                permissionId: permission.id,
                text: `You allowed Peyton to read one file, read-only: ${ownerFile.path} (${ownerFile.size} bytes, SHA-256 ${ownerFile.sha256}). Not its folder or any other file.`,
                at: now(),
                version: ticket.changeVersion
              });
            if (!existing) {
              project.permissions = [...(project.permissions ?? []), permission];
              project.updatedAt = now();
              store.put('projects', project);
              app.queue.onPermissionAdded(previousProject, project);
            } else review.reusedPermissionId = existing.id;
            review.approvedPermissionId = permission.id;
            for (const question of ticket.questions.filter(
              q => !q.answer && permissionAdministrationQuestion(q.question)
            )) {
              question.answer = `Peyton checked its saved project permissions and ${existing ? 'reused this existing' : 'saved this'} owner-approved permission: ${permission.resource} — ${permission.actions.join(', ')}. Limits: ${permission.limits} No other actions were authorized by this decision.`;
              question.answeredAt = now();
              question.answerOrigin = 'project_permissions';
              question.answerPermissionId = permission.id;
              question.answerReviewId = review.id;
              ticket.changeLog.push({
                id: id(),
                kind: 'answer',
                actor: 'project_permissions',
                questionId: question.id,
                text: question.answer,
                previousText: '',
                at: now(),
                version: ticket.changeVersion
              });
            }

            ticket.condition = '';
            ticket.status = 'ready';
          }
          if (proposal.action === 'resume' || (proposal.action === 'no_change' && decisionContinues(ticket, review))) {
            ticket.condition = '';
            if (ticket.status !== 'done')
              ticket.status = ticket.phases.every(p => p.status === 'completed') ? 'review' : 'ready';
          }
          const questions = proposal.questions.map(question => ({
            id: id(),
            question,
            answer: '',
            runId: review.runId,
            createdAt: now()
          }));
          ticket.questions.push(...questions);
          if (proposal.questions.length) ticket.condition = 'needs_input';
          review.status = 'applied';
          if (body.automatic === true) review.appliedBy = 'peyton';
          // Older clients offered only one "review note" box for a single proposed question.
          const answers =
            body.clarificationAnswers ??
            (proposal.action === 'clarify' && questions.length === 1 && feedback ? [feedback] : null);
          if (answers) {
            for (const [index, answer] of answers.entries()) {
              const question = questions[index];
              question.answer = text(answer, 'Your answer', 10000, true);
              question.answeredAt = now();
              recordChange(ticket, {
                kind: 'answer',
                actor: 'review_response',
                questionId: question.id,
                text: question.answer,
                previousText: ''
              });
            }
            answeredClarifications = true;
            ticket.condition = ticket.questions.some(q => !q.answer) ? 'needs_input' : '';
          }
        } else review.status = 'dismissed';
        review.resolvedAt = now();
        review.resolution = resolution;
        review.feedback = feedback;
        if (feedback && !(answeredClarifications && body.clarificationAnswers === undefined)) {
          const note = {
            id: id(),
            text: feedback,
            supersedes: null,
            source: 'decision_review',
            sourceReviewId: review.id,
            createdAt: now()
          };
          ticket.notes.push(note);
          recordChange(ticket, {
            kind: 'decision',
            actor: 'review_response',
            noteId: note.id,
            text: feedback,
            supersedes: null
          });
        }
        stampVerification(ticket, store.where('runs', 'ticketId', ticket.id));
        ticket.updatedAt = now();
        store.put('tickets', ticket);
        let continued = null;
        if (
          resolution === 'approve' &&
          (decisionContinues(ticket, review) || (review.proposal.action === 'revise' && app.queue.current(ticket.id)))
        ) {
          continued = app.queue.continueAfterDecision(ticket.id, review.id);
          if (continued) review.continuationQueueId = continued.id;
        }
        const saved = store.put('tickets', ticket);
        // The owner's approval is what a waiting autopilot stopped for.
        if (continued) app.autopilot?.resumeAfterOwner(ticket.projectId, ticket.id);
        return saved;
      });
    }
    const blockedRecovery = path.match(/^\/api\/runs\/([^/]+)\/recover-blocked$/);
    if (method === 'POST' && blockedRecovery) {
      if (hasActive()) throw fail('Wait for active work before recovering saved evidence.', 409);
      const run = store.get('runs', blockedRecovery[1]),
        ticket = store.get('tickets', run.ticketId),
        project = ticketView(store.get('projects', run.projectId), ticket);
      const latest = store
        .where('runs', 'ticketId', ticket.id)
        .filter(r => r.type === 'execute')
        .at(-1);
      if (
        run.type !== 'execute' ||
        run.status !== 'failed' ||
        run.error !== 'Worker returned an invalid execution result.' ||
        latest?.id !== run.id ||
        ticket.revision !== run.revision ||
        ticket.status === 'done' ||
        !ticket.phases.some(p => p.id === run.phaseId && p.status === 'pending')
      )
        throw fail('This saved failure is no longer current or cannot be safely recovered.', 409);
      const signature = JSON.stringify(ticket),
        path = join(dataDir, 'runs', run.id, 'result.json'),
        info = await stat(path);
      if (!info.isFile() || info.size > 1000000) throw fail('Saved response is unavailable or too large.');
      const raw = JSON.parse(await readFile(path, 'utf8'));
      if (raw.outcome !== 'needs_input' || raw.questions?.length !== 0 || raw.permissionRequest)
        throw fail('No safe missing-question blocker repair was found.', 409);
      const result = validateResult(raw, 'execute'),
        evidence = await evidenceFingerprint(project);
      if (result.outcome !== 'blocked' || hasActive() || JSON.stringify(store.get('tickets', ticket.id)) !== signature)
        throw fail('The ticket changed while recovering saved evidence.', 409);
      return store.atomic(() => {
        const recovery = {
          kind: 'missing_request',
          at: now(),
          previousStatus: run.status,
          previousError: run.error,
          originalResponse: 'result.json',
          noWorkerCall: true
        };
        store.put('runs', { ...run, status: 'succeeded', error: '', result, recovery });
        ticket.condition = 'blocked';
        ticket.status = 'ready';
        ticket.executionBlocker = {
          ...result.blocker,
          runId: run.id,
          phaseId: run.phaseId,
          revision: ticket.revision,
          at: now(),
          fingerprint: workflowState(ticket, project, evidence)
        };
        ticket.updatedAt = now();
        store.put('tickets', ticket);
        for (const job of app.queue
          .list()
          .filter(j => j.ticketId === ticket.id && !['completed', 'cancelled'].includes(j.status)))
          store.put('queue', {
            ...job,
            status: 'paused',
            reason: 'Blocked on Peyton: ' + result.blocker.reason,
            activeRunId: null
          });
        return { run: store.get('runs', run.id), ticket };
      });
    }
    const decisionRecover = path.match(/^\/api\/tickets\/([^/]+)\/decision-reviews\/([^/]+)\/recover$/);
    if (method === 'POST' && decisionRecover) {
      const ticket = store.get('tickets', decisionRecover[1]),
        project = store.get('projects', ticket.projectId);
      const review = ticket.decisionReviews?.find(r => r.id === decisionRecover[2]);
      if (findRun(ticket.id) || !review || review.status !== 'failed' || review.version !== ticket.changeVersion)
        throw fail('This failed review is no longer current. Refresh the ticket.', 409);
      const signature = decisionSignature(ticket, project, knowledgeFor(project, ticket).context.digest);
      if (review.signature !== signature) throw fail('The ticket or project changed. Request a fresh review.', 409);
      const run = store.get('runs', review.runId);
      if (
        run.type !== 'decision' ||
        run.ticketId !== ticket.id ||
        run.status !== 'failed' ||
        !run.error.startsWith('Peyton returned an invalid decision review')
      )
        throw fail('This failure cannot be recovered from a saved response. Request a fresh review.', 409);
      const path = join(dataDir, 'runs', run.id, 'result.json'),
        info = await stat(path);
      if (!info.isFile() || info.size > 1000000) throw fail('Saved response is unavailable or too large.');
      const { proposal, repairs } = prepareDecision(JSON.parse(await readFile(path, 'utf8')));
      if (!repairs.length) throw fail('No safe format repair was found. Request a fresh review.');
      const fresh = store.get('tickets', ticket.id);
      if (
        findRun(ticket.id) ||
        JSON.stringify(fresh) !== JSON.stringify(ticket) ||
        decisionSignature(
          fresh,
          store.get('projects', project.id),
          knowledgeFor(store.get('projects', project.id), fresh).context.digest
        ) !== signature
      )
        throw fail('The ticket changed while recovering the response. Refresh first.', 409);
      Object.assign(review, {
        status: 'ready',
        proposal,
        error: '',
        endedAt: now(),
        recovery: { sourceRunId: run.id, kind: 'phase_labels', fields: repairs, at: now() }
      });
      ticket.updatedAt = now();
      return store.put('tickets', ticket);
    }
    const decisionRetry = path.match(/^\/api\/tickets\/([^/]+)\/decision-reviews\/([^/]+)\/retry$/);
    if (method === 'POST' && decisionRetry)
      return store.atomic(() => {
        const ticket = store.get('tickets', decisionRetry[1]);
        if (findRun(ticket.id)) throw fail('Wait for the active run before requesting another assessment.', 409);
        const review = ticket.decisionReviews?.find(review => review.id === decisionRetry[2]);
        if (
          !review ||
          !['ready', 'failed', 'interrupted', 'awaiting_provider'].includes(review.status) ||
          review.version !== ticket.changeVersion
        )
          throw fail('This review is not available for retry.', 409);
        review.status = 'superseded';
        ticket.decisionReviews.push({
          id: id(),
          version: ticket.changeVersion,
          status: 'pending',
          createdAt: now(),
          runId: null,
          error: '',
          proposal: null
        });
        ticket.updatedAt = now();
        return store.put('tickets', ticket);
      });
    const reviewMatch = path.match(/^\/api\/tickets\/([^/]+)\/review$/);
    if (method === 'POST' && reviewMatch) {
      const reviewed = store.get('tickets', reviewMatch[1]);
      if (body.decision === 'accept') assertQualityGate(store.get('projects', reviewed.projectId), reviewed, store);
      /** @param {null | { appliedAt: string, files: number }} applied */
      const commit = applied =>
        store.atomic(() => {
          const ticket = store.get('tickets', reviewMatch[1]);
          if (findRun(ticket.id)) throw fail('Finish or cancel the active run before reviewing its deliverables.', 409);
          if (body.revision !== ticket.revision || body.expectedUpdatedAt !== ticket.updatedAt)
            throw fail('This ticket changed while you were reviewing it. Refresh the review before deciding.', 409);
          const decision = choice(body.decision, ['accept', 'request_changes'], 'review decision');
          const feedback = text(body.feedback ?? '', 'Review feedback', 10000, decision === 'request_changes');
          if (reviewUnresolved(ticket))
            throw fail('Resolve Peyton’s pending decision review before accepting or reopening work.', 409);
          if (ticket.questions.some(question => !question.answer))
            throw fail('Resolve open questions before accepting or reopening a completed phase.');
          let phaseId = null;
          if (decision === 'accept') {
            assertLiveConfirmed(ticket, ticketView(store.get('projects', ticket.projectId), ticket));
            assertUnblocked(ticket, store.all('tickets'));
            if (ticket.status !== 'review' || !ticket.phases.every(phase => phase.status === 'completed'))
              throw fail('Complete every phase and move the ticket to Review before accepting.', 409);
            ticket.status = 'done';
            ticket.condition = '';
            if (applied)
              ticket.workCopy = { ...ticket.workCopy, appliedAt: applied.appliedAt, appliedFiles: applied.files };
          } else {
            assertStablePrerequisite(ticket);
            if (!['review', 'done', 'ready'].includes(ticket.status))
              throw fail('There is no completed work ready for a change request.', 409);
            const restart = body.phaseId
              ? ticket.phases.find(p => p.id === body.phaseId && p.status === 'completed')
              : (ticket.phases.find(p => /^build$/i.test(p.name.trim()) && p.status === 'completed') ??
                ticket.phases.find(p => p.status === 'completed'));
            const index = ticket.phases.findIndex(phase => phase.id === restart?.id);
            if (index < 0) throw fail('Choose a completed phase to reopen.');
            phaseId = ticket.phases[index].id;
            for (const phase of ticket.phases.slice(index)) {
              phase.status = 'pending';
              phase.evidence = '';
            }
            if (ticket.liveConfirmation) ticket.liveConfirmation.status = 'awaiting_build';
            ticket.status = 'ready';
            ticket.condition = 'changes_requested';
            ticket.notes.push({
              id: id(),
              text: feedback,
              source: 'review',
              screenshotIds: selectedScreenshots(ticket).map(s => s.id),
              phaseName: ticket.phases[index].name,
              createdAt: now()
            });
          }
          ticket.reviews = [
            ...(ticket.reviews ?? []),
            {
              id: id(),
              decision,
              feedback,
              screenshotIds: selectedScreenshots(ticket).map(s => s.id),
              phaseId,
              revision: ticket.revision,
              runIds: store
                .all('runs')
                .filter(run => run.ticketId === ticket.id && run.revision === ticket.revision)
                .map(run => run.id),
              at: now()
            }
          ];
          ticket.updatedAt = new Date(
            Math.max(Date.now(), Date.parse(ticket.updatedAt || ticket.createdAt) + 1)
          ).toISOString();
          store.put('tickets', ticket);
          if (decision === 'request_changes')
            ticket.reviews.at(-1).restartQueueId = app.queue.restartAfterReview(ticket.id, ticket.reviews.at(-1).id).id;
          store.put('tickets', ticket);
          // A repeated rejection asks for guidance and holds the rework that was just queued until the owner reads it.
          if (decision === 'request_changes') app.noteTrouble?.(ticket.id);
          else app.autopilot?.afterAcceptance(ticket);
          return store.get('tickets', ticket.id);
        });
      // Accepting a ticket with its own working copy applies its changes to the project folder first.
      if (
        body.decision !== 'accept' ||
        !hasWorkspace(reviewed) ||
        body.revision !== reviewed.revision ||
        body.expectedUpdatedAt !== reviewed.updatedAt
      )
        return commit(null);
      if (findRun(reviewed.id) || app.maintenance)
        throw fail('Finish or cancel the active run before reviewing its deliverables.', 409);
      const project = store.get('projects', reviewed.projectId);
      if (reviewed.verified?.evidenceKey) {
        const { assertAdopted } = await import('../../evidence-reconciliation.mjs');
        await assertAdopted(app, project, reviewed);
      }
      const apply = async () => {
        await app.sourceControl?.checkpoint(project, null, 'Before applying ticket', reviewed.id);
        await app.sourceControl?.checkpoint(project, reviewed, 'Accepted copy', reviewed.id);
        const { saved } = await acceptWithCopy({ dataDir, project, ticket: reviewed, commit });
        await app.sourceControl?.checkpoint(project, null, 'Applied ticket', reviewed.id);
        return saved;
      };
      if (project.integration !== true) return apply();
      if (hasActive() || app.queue.preferences().paused) throw fail('Integration needs idle, unpaused dispatch.', 409);
      if (
        reviewUnresolved(reviewed) ||
        reviewed.questions.some(q => !q.answer) ||
        !reviewed.phases.every(p => p.status === 'completed')
      )
        throw fail('Resolve decisions and finish all phases before integration.', 409);
      assertLiveConfirmed(reviewed, ticketView(project, reviewed));
      return app.maintain(
        async () => {
          await checkIntegration(app, project, reviewed);
          if (app.closing) throw fail('Peyton is closing. Nothing applied.', 409);
          return apply();
        },
        { resetConnector: false }
      );
    }
    return NEXT;
  }
}

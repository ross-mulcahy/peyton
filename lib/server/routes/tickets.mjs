import { runAuthenticatedPair } from '../../authenticated-pair.mjs';
import { comparisonView, pairResponses, prepareComparison, revealComparison } from '../../build-comparison.mjs';
import { correctionRequired } from '../../quality.mjs';
import { ticketView } from '../../ticket-folder.mjs';
import { discardWorkspace, revertWorkspace } from '../../ticket-workspace.mjs';
import { stampVerification } from '../../autonomy.mjs';
import { recordChange } from '../../decision-review.mjs';
import {
  assertLiveConfirmed,
  bundleIdentity,
  armLiveConfirmation,
  livePlan,
  liveResults,
  normalizeLivePlan
} from '../../live-confirmation.mjs';
import { validateDependencies, assignment, assertUnblocked } from '../../planning.mjs';
import { permissionAdministrationQuestion, activePermissions } from '../../project-permissions.mjs';
import { choice, fail, now, text, statuses, id } from '../../store.mjs';
import { reviewUnresolved, ticketBaseline } from '../../ticket-state.mjs';
import { currentVerification } from '../../verification.mjs';
import { reviewEvidence } from '../../review-evidence.mjs';
import { NEXT } from './next.mjs';
import { workerProviders } from '../../providers.mjs';

// Tickets: create, plan, edit, answer, live confirmation, notes, phases and knowledge.
// Returns NEXT when no route in this group matches.
export function createTicketsRoutes(app) {
  const {
    store,
    allowedProviders,
    assertProvider,
    normalizePhases,
    findRun,
    assertStablePrerequisite,
    notifyUpdate,
    knowledgeFor,
    hasActive,
    dataDir
  } = app;
  // The owner replaces a started (baselined) ticket with a revised version of itself: same ticket and links,
  // the previous version kept in its revision history, phases start again. No AI call, no decision review.
  function reviseTicket(ticketId, body) {
    return store.atomic(() => {
      const ticket = store.get('tickets', ticketId);
      if (body.expectedUpdatedAt !== ticket.updatedAt) throw fail('Ticket changed. Reload before revising it.', 409);
      if (!ticket.baseline) throw fail('This ticket has not started yet. Edit it directly.', 409);
      if (ticket.status === 'done') throw fail('This ticket is accepted. Create a follow-up ticket instead.', 409);
      if (findRun(ticket.id)) throw fail('Wait for this ticket’s run to finish before revising it.', 409);
      assertStablePrerequisite(ticket);
      const jobs = store
        .all('queue')
        .filter(job => job.ticketId === ticket.id && !['completed', 'cancelled'].includes(job.status));
      if (jobs.some(job => job.status === 'running'))
        throw fail('Wait for the queued run on this ticket to finish before revising it.', 409);
      const reason = text(body.reason ?? '', 'Reason for the revision', 4000);
      const title = text(body.title, 'Title', 200, true),
        riskFirst = text(body.riskFirst ?? ticket.riskFirst ?? '', 'Riskiest assumption', 1000),
        requirements = text(body.requirements ?? '', 'Requirements'),
        acceptance = text(body.acceptance ?? '', 'Acceptance criteria');
      // Phases keep their saved worker when the name stays the same.
      const assigned = new Map(ticket.phases.map(phase => [phase.name, phase.assignment]));
      const names = Array.isArray(body.phases)
        ? body.phases
        : String(body.phases ?? '')
            .split('\n')
            .map(name => name.trim())
            .filter(Boolean);
      const revisedPhases = normalizePhases(
        (names.length ? names : ticket.phases.map(p => p.name)).map(name =>
          assigned.get(name) ? { name, assignment: assigned.get(name) } : name
        )
      );
      if (
        title === ticket.title &&
        requirements === ticket.requirements &&
        acceptance === ticket.acceptance &&
        riskFirst === (ticket.riskFirst ?? '') &&
        revisedPhases.map(p => p.name).join('\n') === ticket.phases.map(p => p.name).join('\n')
      )
        throw fail('Nothing changed. Edit the title, requirements, acceptance or phases first.');
      const at = now();
      const { verified, executionBlocker, loopGuard, ...rest } = ticket;
      const revised = {
        ...rest,
        revisionHistory: [...(ticket.revisionHistory ?? []), ticketBaseline(ticket, at, null)],
        title,
        requirements,
        acceptance,
        riskFirst,
        phases: revisedPhases,
        revision: ticket.revision + 1,
        status: 'ready',
        condition: '',
        notes: [
          ...ticket.notes,
          {
            id: id(),
            text: `Owner revised this ticket (revision ${ticket.revision} → ${ticket.revision + 1}).${reason ? ` Why: ${reason}` : ''} Earlier work on the previous version may not fit the new requirements.`,
            source: 'revision',
            createdAt: at
          }
        ],
        ...(ticket.liveConfirmation
          ? { liveConfirmation: { ...ticket.liveConfirmation, status: 'awaiting_build' } }
          : {}),
        // Open assessments were about the previous version.
        decisionReviews: (ticket.decisionReviews ?? []).map(review =>
          ['pending', 'awaiting_provider', 'ready', 'failed', 'interrupted'].includes(review.status)
            ? { ...review, status: 'superseded' }
            : review
        ),
        updatedAt: at
      };
      for (const job of jobs)
        store.put('queue', {
          ...store.get('queue', job.id),
          status: 'cancelled',
          reason: 'Replaced by your revision of the ticket. Start the new version from the ticket.',
          updatedAt: at
        });
      return store.put('tickets', revised);
    });
  }
  // Reset a ticket's working copy, or undo an accepted ticket in the project folder.
  async function workCopyAction(ticketId, body) {
    if (hasActive() || app.maintenance) throw fail('Finish active work before changing a working copy.', 409);
    const ticket = store.get('tickets', ticketId),
      project = store.get('projects', ticket.projectId);
    if (body.expectedUpdatedAt !== ticket.updatedAt) throw fail('Ticket changed. Reload before continuing.', 409);
    if (!ticket.workCopy) throw fail('This ticket has no working copy.', 409);
    const action = choice(body.action, ['reset', 'revert'], 'working copy action');
    const ids = { dataDir, projectId: project.id, ticketId: ticket.id };
    if (action === 'reset') {
      if (ticket.status === 'done') throw fail('Undo the accepted ticket before resetting its working copy.', 409);
      await discardWorkspace({ ...ids, folder: ticket.workCopy.folder ?? project.path, all: true });
      const { verified, ...rest } = ticket;
      return store.put('tickets', {
        ...rest,
        workCopy: null,
        phases: ticket.phases.map(({ checksPending, reviewPending, ...phase }) => ({
          ...phase,
          status: 'pending',
          evidence: ''
        })),
        ...(ticket.liveConfirmation
          ? { liveConfirmation: { ...ticket.liveConfirmation, status: 'awaiting_build' } }
          : {}),
        status: ticket.status === 'inbox' ? 'inbox' : 'ready',
        condition: '',
        updatedAt: now()
      });
    }
    if (ticket.status !== 'done' || !ticket.workCopy.appliedAt)
      throw fail('Only an accepted ticket whose files were applied can be undone.', 409);
    if (ticket.workCopy.folder && ticket.workCopy.folder !== project.path)
      throw fail('The project folder changed since this ticket was applied.', 409);
    const later = store
      .all('tickets')
      .filter(other => other.status === 'done' && (other.dependencies ?? []).includes(ticket.id));
    if (later.length)
      throw fail(`Undo ${later.map(other => other.title).join(', ')} first: they build on this ticket.`, 409);
    let result;
    try {
      await app.sourceControl?.checkpoint(project, null, 'Before undo', ticket.id);
      result = await revertWorkspace({ ...ids, target: project.path });
      if (result.status === 'reverted') await app.sourceControl?.checkpoint(project, null, 'Undid ticket', ticket.id);
    } catch (error) {
      if (error.code === 'ENOENT') throw fail('There is nothing left to undo for this ticket.', 409);
      throw error;
    }
    if (result.status === 'conflict')
      throw fail(
        `Peyton undid nothing: ${result.conflicts.slice(0, 20).join(', ')} changed in the project folder after this ticket was applied.`,
        409
      );
    return store.put('tickets', {
      ...ticket,
      status: 'review',
      workCopy: { ...ticket.workCopy, appliedAt: null, appliedFiles: 0, revertedAt: now() },
      updatedAt: now()
    });
  }
  return async function ticketsRoutes(method, path, body) {
    const comparison = path.match(/^\/api\/tickets\/([a-f0-9-]{36})\/comparison$/);
    if (method === 'POST' && comparison) {
      const ticket = store.get('tickets', comparison[1]),
        project = store.get('projects', ticket.projectId);
      if (
        ticket.updatedAt !== body.expectedUpdatedAt ||
        hasActive() ||
        app.queue.preferences().paused ||
        store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running')
      )
        throw fail('Refresh this ticket and wait for an idle, unpaused workspace.', 409);
      return app.maintain(
        async () => {
          try {
            if (body.action === 'authenticated') return await runAuthenticatedPair(app, project, ticket, body);
            if (body.action === 'show') return await revealComparison(app, project, ticket, body.pairId, body.index);
            if (body.action !== 'prepare') throw fail('Choose a comparison action.');
            if (
              store.all('local_settings').find(r => r.id === 'comparison:' + ticket.id)?.pairId !== body.pairId &&
              body.pairId !== undefined
            )
              throw fail('The comparison changed. Refresh the ticket.', 409);
            await prepareComparison(app, project, ticket, { reuse: !body.pairId });
            return { prepared: true };
          } catch (error) {
            if (error.status) throw error;
            throw fail(
              'Could not verify both app copies. Check signing and the project folder, then prepare the pair again.',
              409
            );
          }
        },
        { resetConnector: false }
      );
    }
    const preview = path.match(/^\/api\/tickets\/([^/]+)\/preview$/);
    if (method === 'POST' && preview) return app.preview.open(preview[1], body);
    let match;
    match = path.match(/^\/api\/tickets\/([^/]+)\/review-evidence$/);
    if (method === 'GET' && match) {
      const ticket = store.get('tickets', match[1]);
      return reviewEvidence(
        ticketView(store.get('projects', ticket.projectId), ticket),
        ticket,
        store.where('runs', 'ticketId', ticket.id)
      );
    }
    if (method === 'POST' && path === '/api/tickets') {
      const project = store.get('projects', body.projectId);
      const provider =
        body.provider === null || body.provider === ''
          ? null
          : (body.provider ?? allowedProviders(project.workspace)[0] ?? null);
      if (provider !== null) {
        choice(provider, workerProviders, 'provider');
        assertProvider(project.workspace, provider);
      }
      return store.atomic(() => {
        const ticket = store.newTicket(project, { ...body, phases: undefined, provider, captureId: null });
        if (body.phases !== undefined) ticket.phases = normalizePhases(body.phases);
        ticket.dependencies = validateDependencies(ticket, body.dependencies ?? [], store.all('tickets'));
        for (const phase of ticket.phases)
          if (phase.assignment?.provider && phase.assignment.provider !== 'manual')
            assertProvider(ticket.workspace, phase.assignment.provider);
        return store.put('tickets', ticket);
      });
    }
    const planningMatch = path.match(/^\/api\/tickets\/([^/]+)\/planning$/);
    if (method === 'POST' && planningMatch)
      return store.atomic(() => {
        const ticket = store.get('tickets', planningMatch[1]);
        // A baselined ticket keeps its scope and prerequisites (TK-02), but which
        // worker, model and effort run its remaining phases is routing, not scope:
        // the owner may change it without a new revision. Completed phases keep the
        // assignment that did the work, and every change is kept in routingHistory.
        const routingOnly =
          ticket.baseline &&
          (body.dependencies === undefined ||
            JSON.stringify([...body.dependencies].sort()) === JSON.stringify([...(ticket.dependencies ?? [])].sort()));
        if (ticket.baseline && !routingOnly)
          throw fail(
            'This ticket is baselined. Its prerequisites are locked; propose changes through Questions & decisions. You can still change who runs its remaining phases.',
            409
          );
        if (findRun(ticket.id)) throw fail('Finish the run before editing the plan.', 409);
        assertStablePrerequisite(ticket);
        if (body.expectedUpdatedAt && body.expectedUpdatedAt !== ticket.updatedAt)
          throw fail('Ticket changed. Reload before saving the plan.', 409);
        if (body.dependencies !== undefined && !ticket.baseline)
          ticket.dependencies = validateDependencies(ticket, body.dependencies, store.all('tickets'));
        if (body.assignments !== undefined) {
          if (
            !Array.isArray(body.assignments) ||
            body.assignments.length > 8 ||
            new Set(body.assignments.map(item => item?.phaseId)).size !== body.assignments.length
          )
            throw fail('Invalid phase assignments.');
          for (const item of body.assignments) {
            const phase = ticket.phases.find(phase => phase.id === item?.phaseId);
            if (!phase) throw fail('Phase not found.');
            const value = assignment(item);
            if (phase.status === 'completed' && JSON.stringify(value) !== JSON.stringify(assignment(phase.assignment)))
              throw fail('Reopen completed work before changing its assignment.');
            if (value.provider && value.provider !== 'manual') assertProvider(ticket.workspace, value.provider);
            if (ticket.baseline && JSON.stringify(value) !== JSON.stringify(assignment(phase.assignment)))
              ticket.routingHistory = [
                ...(ticket.routingHistory ?? []),
                { phaseId: phase.id, from: assignment(phase.assignment), to: value, at: now() }
              ].slice(-200);
            phase.assignment = value;
          }
        }
        ticket.updatedAt = now();
        return store.put('tickets', ticket);
      });
    match = path.match(/^\/api\/tickets\/([^/]+)\/revise$/);
    if (method === 'POST' && match) return reviseTicket(match[1], body);
    match = path.match(/^\/api\/tickets\/([^/]+)\/work-copy$/);
    if (method === 'POST' && match) return workCopyAction(match[1], body);
    match = path.match(/^\/api\/tickets\/([^/]+)$/);
    if (method === 'PATCH' && match) {
      const ticket = store.get('tickets', match[1]);
      if (ticket.baseline) throw fail('This ticket is baselined. Propose changes through Questions & decisions.', 409);
      if (findRun(ticket.id)) throw fail('Cancel or finish the run before editing this ticket.', 409);
      assertStablePrerequisite(ticket);
      const updated = { ...ticket };
      if (body.expectedUpdatedAt && body.expectedUpdatedAt !== ticket.updatedAt)
        throw fail('Ticket changed. Reload before saving.', 409);
      for (const [field, max] of /** @type {[string, number][]} */ ([
        ['title', 200],
        ['requirements', 20000],
        ['acceptance', 20000],
        ['riskFirst', 1000]
      ])) {
        if (body[field] !== undefined) updated[field] = text(body[field], field, max, field === 'title');
      }
      if (body.priority !== undefined) updated.priority = choice(body.priority, ['low', 'medium', 'high'], 'priority');
      if (body.provider !== undefined) {
        updated.provider =
          body.provider === '' || body.provider === null ? null : choice(body.provider, workerProviders, 'provider');
        if (updated.provider !== null && updated.provider !== ticket.provider)
          assertProvider(ticket.workspace, updated.provider);
      }
      const changed =
        updated.requirements !== ticket.requirements ||
        updated.acceptance !== ticket.acceptance ||
        (updated.riskFirst ?? '') !== (ticket.riskFirst ?? '') ||
        body.phases !== undefined;
      if (changed) {
        updated.revision++;
        updated.phases = normalizePhases(body.phases ?? ticket.phases);
        if (body.phases !== undefined)
          for (const phase of updated.phases)
            if (phase.assignment.provider && phase.assignment.provider !== 'manual')
              assertProvider(ticket.workspace, phase.assignment.provider);
        updated.status = 'inbox';
        updated.condition = '';
      }
      if (body.status !== undefined) {
        const status = choice(body.status, statuses, 'status');
        if (['review', 'done'].includes(status)) assertUnblocked(updated, store.all('tickets'));
        if (status === 'done' && correctionRequired(store, ticket) && ticket.status !== 'done')
          throw fail('Use delivery review for the independent QA retest.', 409);
        if (status === 'in_progress') throw fail('Start a phase to move a ticket into progress.');
        if (['done', 'review'].includes(status) && !updated.phases.every(p => p.status === 'completed'))
          throw fail('Complete all phases before review or acceptance.');
        updated.status = status;
        if (['done', 'review'].includes(status))
          assertLiveConfirmed(ticket, ticketView(store.get('projects', ticket.projectId), ticket));
        if (status === 'done' && ticket.status !== 'done')
          updated.reviews = [
            ...(updated.reviews ?? []),
            {
              id: id(),
              decision: 'accept',
              feedback: 'Accepted through the ticket status control.',
              phaseId: null,
              revision: updated.revision,
              runIds: [],
              at: now()
            }
          ];
      }
      updated.updatedAt = now();
      return store.put('tickets', updated);
    }
    const answerBatch = path.match(/^\/api\/tickets\/([^/]+)\/answers$/);
    if (method === 'POST' && answerBatch)
      return store.atomic(() => {
        const ticket = store.get('tickets', answerBatch[1]);
        if (
          !Array.isArray(body.answers) ||
          !body.answers.length ||
          body.answers.length > 100 ||
          new Set(body.answers.map(a => a.questionId)).size !== body.answers.length
        )
          throw fail('Provide 1–100 distinct question answers.');
        const changes = body.answers.map(a => {
          const question = ticket.questions.find(q => q.id === a.questionId);
          if (!question) throw fail('Question no longer exists. Refresh the ticket.', 409);
          if (a.expectedAnswer !== question.answer) throw fail('An answer changed. Refresh before saving.', 409);
          return { question, answer: text(a.answer, 'Answer', 10000, true) };
        });
        for (const { question, answer } of changes) {
          if (question.answer === answer) continue;
          recordChange(ticket, {
            kind: 'answer',
            questionId: question.id,
            text: answer,
            previousText: question.answer || ''
          });
          question.answer = answer;
          question.answeredAt = now();
          delete question.answerSources;
          delete question.answerOrigin;
          delete question.answerReviewId;
        }
        ticket.condition = ticket.questions.some(q => !q.answer) ? 'needs_input' : '';
        return store.put('tickets', ticket);
      });
    match = path.match(/^\/api\/tickets\/([^/]+)\/questions\/([^/]+)$/);
    if (method === 'POST' && match) {
      const ticket = store.get('tickets', match[1]);
      const question = ticket.questions.find(q => q.id === match[2]);
      if (!question) throw fail('Question not found.', 404);
      if (body.expectedAnswer !== undefined && body.expectedAnswer !== question.answer)
        throw fail('This answer changed. Refresh before correcting it.', 409);
      const answer = text(body.answer, 'Answer', 10000, true);
      if (question.answer === answer) return ticket;
      recordChange(ticket, {
        kind: 'answer',
        questionId: question.id,
        text: answer,
        previousText: question.answer || ''
      });
      question.answer = answer;
      question.answeredAt = now();
      delete question.answerSources;
      delete question.answerOrigin;
      delete question.answerReviewId;
      ticket.condition = ticket.questions.some(q => !q.answer) ? 'needs_input' : '';
      ticket.updatedAt = now();
      return store.put('tickets', ticket);
    }
    match = path.match(/^\/api\/tickets\/([^/]+)\/live-confirmation$/);
    if (method === 'POST' && match) {
      const ticket = store.get('tickets', match[1]),
        project = ticketView(store.get('projects', ticket.projectId), ticket),
        original = JSON.stringify(ticket);
      if (findRun(ticket.id)) throw fail('Wait for this ticket’s current run to finish.', 409);
      if (body.action === 'configure') {
        if (ticket.liveConfirmation) throw fail('Live confirmation is already configured.', 409);
        bundleIdentity(project, body.bundle);
        const plan = normalizeLivePlan(body.plan);
        ticket.liveConfirmation = {
          bundle: body.bundle,
          status: 'awaiting_build',
          history: [],
          ...(plan ? { plan } : {})
        };
        const { service, checks } = livePlan(ticket.liveConfirmation);
        ticket.changeLog = [
          ...(ticket.changeLog ?? []),
          {
            id: id(),
            kind: 'decision',
            actor: 'live_confirmation_policy',
            version: ticket.changeVersion ?? 0,
            text: `Require owner confirmation of real ${service} on the exact tested bundle (${checks.map(c => c.question).join(' ')}); mocks and offline modes do not satisfy this gate.`,
            at: now()
          }
        ];
        const phase = ticket.phases.find(p => p.status !== 'completed') ?? ticket.phases.at(-1);
        const pendingTicket = {
          ...ticket,
          phases: ticket.phases.map(p => (p.id === phase?.id ? { ...p, status: 'pending', evidence: '' } : p))
        };
        const evidence =
          phase && /^(?:(?:automated |local )?(?:verify|verification|tests?|testing|qa))$/i.test(phase.name)
            ? await currentVerification(
                project,
                pendingTicket,
                phase,
                store
                  .where('runs', 'ticketId', pendingTicket.id)
                  .filter(r => r.type !== 'execute' || r.phaseId !== phase.id)
              )
            : null;
        if (evidence) {
          phase.status = 'pending';
          phase.evidence = '';
          for (const key of body.replaceQuestionIds ?? []) {
            const q = ticket.questions.find(q => q.id === key && !q.answer);
            if (!q) throw fail('The question changed. Refresh first.', 409);
            q.answer = `Superseded by the exact-build real ${livePlan(ticket.liveConfirmation).service} confirmation gate. No offline or mock observation is claimed.`;
            q.answerOrigin = 'workflow';
            q.answeredAt = now();
          }
          armLiveConfirmation(ticket, project, evidence.id, phase);
        } else if (ticket.phases.every(p => p.status === 'completed')) {
          ticket.phases.at(-1).status = 'pending';
          ticket.phases.at(-1).evidence = '';
          ticket.status = 'ready';
          ticket.condition = '';
        }
      } else {
        const gate = ticket.liveConfirmation;
        if (!gate || !['awaiting_confirmation', 'artifact_unavailable', 'confirmed'].includes(gate.status))
          throw fail('Finish Build and Verify before live confirmation.', 409);
        if (body.action === 'reverify') {
          ticket.phases.at(-1).status = 'pending';
          ticket.phases.at(-1).evidence = '';
          gate.status = 'awaiting_build';
          ticket.status = 'ready';
          ticket.condition = '';
          recordChange(ticket, {
            kind: 'decision',
            text: `Re-verify the current app bundle once, then wait for exact-build real ${livePlan(gate).service} confirmation. Do not rerun Build without a demonstrated defect.`
          });
        } else {
          if (gate.status !== 'awaiting_confirmation' || gate.revision !== ticket.revision)
            throw fail('This live confirmation is no longer current.', 409);
          const artifact = bundleIdentity(project, gate.bundle);
          if (body.sha256 !== gate.artifact.sha256 || artifact.sha256 !== gate.artifact.sha256)
            throw fail('The app bundle changed. Use Re-verify current build before confirming.', 409);
          if (body.observedBuild !== gate.artifact.label)
            throw fail('Enter the exact version and build shown in the app.', 409);
          const plan = livePlan(gate),
            results = liveResults(plan, body);
          const passed = Object.values(results).every(value => value === 'yes');
          if (!passed && !text(body.feedback ?? '', 'What failed', 2000, true)) throw fail('Describe what failed.');
          const observation = {
            artifact: gate.artifact,
            results,
            ...(gate.plan ? {} : { inbox: results.inbox, refresh: results.refresh }),
            feedback: text(body.feedback ?? '', 'Observation', 2000),
            revision: ticket.revision,
            at: now(),
            source: 'owner'
          };
          gate.history.push(observation);
          if (passed && gate.phaseId) {
            const phase = ticket.phases.find(p => p.id === gate.phaseId);
            if (phase) {
              phase.status = 'completed';
              phase.evidence = `Automated checks plus owner-confirmed real ${plan.service} checks on ${artifact.label}; bundle ${artifact.sha256}.`;
            }
          }
          gate.status = passed ? 'confirmed' : 'failed';
          ticket.condition = passed ? '' : 'needs_input';
          if (!passed) {
            for (const phase of ticket.phases) {
              phase.status = 'pending';
              phase.evidence = '';
            }
            ticket.status = 'ready';
          }
          const summary = plan.checks.map(check => `${check.question} ${results[check.id]}`).join(' ');
          const message = passed
            ? `Owner confirmed real ${plan.service} on ${artifact.label}: ${summary} This is live owner-reported evidence for bundle ${artifact.sha256}; final acceptance remains separate.`
            : `Owner reports a live ${plan.service} failure on ${artifact.label}: ${summary} ${observation.feedback} Investigate this new evidence; passing mocks did not verify recovery.`;
          ticket.notes.push({ id: id(), text: message, source: 'live_confirmation', createdAt: now() });
          recordChange(ticket, { kind: 'answer', actor: 'live_confirmation', text: message });
        }
      }
      if (findRun(ticket.id) || JSON.stringify(store.get('tickets', ticket.id)) !== original)
        throw fail('Ticket changed. Refresh first.', 409);
      ticket.updatedAt = now();
      const saved = store.put('tickets', ticket);
      app.queue.kick();
      return saved;
    }
    match = path.match(/^\/api\/tickets\/([^/]+)\/notes$/);
    if (method === 'POST' && match) {
      const ticket = store.get('tickets', match[1]);
      const value = text(body.text, 'Decision', 10000, true);
      if (body.comparisonId !== undefined) {
        const pair = comparisonView(store.all('local_settings'), store.get('projects', ticket.projectId), ticket);
        if (!pair || pair.id !== body.comparisonId || body.supersedes)
          throw fail('The comparison changed. Reopen this ticket before reporting.', 409);
        if (!pairResponses(pair.builds, value))
          throw fail(
            'Keep both build labels and enter one result on each line. Include failures or anything you could not test.',
            409
          );
      }
      if (
        body.supersedes &&
        (!ticket.notes.some(note => note.id === body.supersedes) ||
          ticket.notes.some(note => note.supersedes === body.supersedes))
      )
        throw fail('Decision to replace was not found.');
      if (
        !body.supersedes &&
        ticket.notes.some(
          n =>
            n.text === value &&
            (!body.comparisonId || n.comparisonId === body.comparisonId) &&
            !ticket.notes.some(other => other.supersedes === n.id)
        )
      )
        return ticket;
      const note = {
        id: id(),
        text: value,
        supersedes: body.supersedes || null,
        createdAt: now(),
        ...(body.comparisonId ? { comparisonId: body.comparisonId } : {})
      };
      ticket.notes.push(note);
      recordChange(ticket, { kind: 'decision', noteId: note.id, text: value, supersedes: note.supersedes });
      ticket.updatedAt = now();
      return store.put('tickets', ticket);
    }
    match = path.match(/^\/api\/tickets\/([^/]+)\/phases\/([^/]+)\/complete$/);
    if (method === 'POST' && match) {
      const ticket = store.get('tickets', match[1]);
      if (
        ticket.liveConfirmation &&
        ['awaiting_confirmation', 'artifact_unavailable'].includes(ticket.liveConfirmation.status)
      )
        throw fail('Use the exact-build live confirmation form to finish Verify.', 409);
      if (reviewUnresolved(ticket)) throw fail('Resolve Peyton’s decision review before completing a phase.', 409);
      if (findRun(ticket.id)) throw fail('Wait for the run before changing phases.', 409);
      assertUnblocked(ticket, store.all('tickets'));
      if (ticket.questions.some(q => !q.answer)) throw fail('Answer the open questions first.');
      const phase = ticket.phases.find(p => p.status !== 'completed');
      if (!phase || phase.id !== match[2]) throw fail('Only the next incomplete phase can be completed.');
      ticket.baseline ??= ticketBaseline(ticket, now());
      phase.evidence = text(body.evidence, 'Completion evidence', 10000, true);
      phase.status = 'completed';
      ticket.status = ticket.phases.every(p => p.status === 'completed') ? 'review' : 'ready';
      ticket.condition = '';
      armLiveConfirmation(ticket, ticketView(store.get('projects', ticket.projectId), ticket), null);
      stampVerification(ticket, store.where('runs', 'ticketId', ticket.id));
      ticket.updatedAt = now();
      if (ticket.status === 'review')
        notifyUpdate({
          key: `ticket:${ticket.id}:review:${ticket.revision}`,
          workspace: ticket.workspace,
          ticketId: ticket.id,
          kind: 'complete',
          title: 'Deliverables ready for review',
          message: ticket.title
        });
      return store.put('tickets', ticket);
    }
    const sharedKnowledge = path.match(/^\/api\/projects\/([^/]+)\/knowledge$/);
    if (method === 'GET' && sharedKnowledge) {
      const project = store.get('projects', sharedKnowledge[1]);
      const ticket = body.ticketId ? store.get('tickets', body.ticketId) : null;
      return knowledgeFor(project, ticket);
    }
    const ticketKnowledge = path.match(/^\/api\/tickets\/([^/]+)\/project-knowledge$/);
    if (method === 'GET' && ticketKnowledge) {
      const ticket = store.get('tickets', ticketKnowledge[1]);
      return knowledgeFor(store.get('projects', ticket.projectId), ticket);
    }
    const contextReview = path.match(/^\/api\/tickets\/([^/]+)\/context-review$/);
    if (method === 'POST' && contextReview)
      return store.atomic(() => {
        const ticket = store.get('tickets', contextReview[1]);
        if (ticket.decisionReviews?.some(review => ['pending', 'running'].includes(review.status)))
          throw fail('A decision assessment is already pending.', 409);
        const project = store.get('projects', ticket.projectId),
          checked = [];
        for (const question of ticket.questions.filter(
          q => !q.answer && permissionAdministrationQuestion(q.question)
        )) {
          const grants = activePermissions(project).map(({ id, capability, resource, actions, limits }) => ({
            id,
            capability,
            resource,
            actions,
            limits
          }));
          question.answer = `Peyton checked its own saved active project permissions at ${now()}. ${grants.length ? `Currently approved operations: ${JSON.stringify(grants)}.` : 'No additional project permissions are currently approved.'} Unlisted actions are not authorized. This is a saved-state check, not a new approval; the owner does not need to inspect settings.`;
          question.answeredAt = now();
          question.answerOrigin = 'project_permissions';
          checked.push(question);
        }
        recordChange(ticket, {
          kind: 'decision',
          actor: 'project_context',
          text: 'Review unresolved questions using authoritative current project.permissions and shared project knowledge. Resolve internal permission lookup questions through a specific authorize proposal when access is missing; Peyton will record the saved grant when the owner approves. Do not ask the owner to inspect or edit Peyton settings. Propose source-linked answers for other information already established in tickets. Leave genuinely new decisions unanswered; do not execute work.'
        });
        for (const question of checked) {
          question.answerReviewId = ticket.decisionReviews.at(-1).id;
          ticket.changeLog.push({
            id: id(),
            kind: 'answer',
            actor: 'project_permissions',
            questionId: question.id,
            text: question.answer,
            previousText: '',
            at: question.answeredAt,
            version: ticket.changeVersion
          });
        }
        if (!ticket.questions.some(q => !q.answer) && ticket.condition === 'needs_input') ticket.condition = '';
        return store.put('tickets', ticket);
      });
    return NEXT;
  };
}

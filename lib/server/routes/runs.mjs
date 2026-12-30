import { assignment } from '../../planning.mjs';
import { autonomyLevel } from '../../autonomy.mjs';
import { fail } from '../../store.mjs';
import { validateResult } from '../../workers.mjs';
import { NEXT } from './next.mjs';

// Runs: start, cancel, draft recommendations and import.
// Returns NEXT when no route in this group matches.
export function createRunsRoutes(app) {
  const { startRun, active, store, draftRecommendations, assertProvider, allowedProviders } = app;
  return async function runsRoutes(method, path, body) {
    let match;
    if (method === 'POST' && path === '/api/runs') return startRun(body);
    match = path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
    if (method === 'POST' && match) {
      const controller = active.get(match[1]);
      if (!controller) throw fail('This run is no longer active.', 409);
      controller.abort('Cancelled by you');
      return { ok: true };
    }
    const draftRecommendationMatch = path.match(/^\/api\/runs\/([^/]+)\/draft-recommendations$/);
    if (method === 'POST' && draftRecommendationMatch) {
      const run = store.get('runs', draftRecommendationMatch[1]);
      const { project, drafts, ...preview } = await draftRecommendations(run, body.tickets ?? run.result?.tickets);
      return preview;
    }
    match = path.match(/^\/api\/runs\/([^/]+)\/import$/);
    if (method === 'POST' && match) {
      const source = store.get('runs', match[1]);
      if (source.goal || source.automaticPlan?.objectiveId)
        throw fail('Managed build plans are imported only during goal planning.', 409);
      let reviewed = null,
        reviewedAssignments = null;
      if (Array.isArray(body.tickets) && body.tickets.some(t => t?.assignments !== undefined)) {
        reviewed = await draftRecommendations(source, body.tickets);
        if (body.recommendationsFingerprint !== reviewed.fingerprint)
          throw fail(
            'Drafts, project context, providers or models changed. Refresh recommendations before importing.',
            409
          );
        reviewedAssignments = body.tickets.map((draft, index) => {
          if (!Array.isArray(draft.assignments) || draft.assignments.length !== reviewed.drafts[index].phases.length)
            throw fail('Review one assignment for each draft phase.');
          return draft.assignments.map(value => {
            const selected = assignment(value);
            if (!selected.provider) throw fail('Choose an explicit worker or manual assignment for each phase.');
            if (selected.provider !== 'manual') {
              assertProvider(reviewed.project.workspace, selected.provider);
              if (!reviewed.providers.includes(selected.provider))
                throw fail('The selected worker is not connected. Refresh recommendations.', 409);
              if (selected.provider === 'codex') {
                const model = reviewed.models.find(m => m.model === selected.model);
                if (!model || !model.efforts.includes(selected.effort))
                  throw fail('Choose an available Codex model and supported effort.');
              }
            }
            return selected;
          });
        });
      }
      const imported = store.atomic(() => {
        const run = store.get('runs', match[1]);
        if (run.type !== 'scope' || run.status !== 'succeeded')
          throw fail('Only successful scoping runs can be imported.');
        if (run.imported) throw fail('These tickets were already imported.', 409);
        const proposal = validateResult({ summary: run.result.summary, tickets: body.tickets }, 'scope');
        const project = store.get('projects', run.projectId);
        if (reviewed && JSON.stringify(project) !== JSON.stringify(reviewed.project))
          throw fail('Project changed. Refresh draft recommendations.', 409);
        const tickets = proposal.tickets.map((t, index) =>
          store.newTicket(project, {
            ...t,
            ...(reviewedAssignments
              ? {
                  phases: t.phases.map((name, phaseIndex) => ({
                    name,
                    assignment: reviewedAssignments[index][phaseIndex]
                  }))
                }
              : {}),
            provider: allowedProviders(project.workspace).includes(run.provider) ? run.provider : null,
            captureId: null
          })
        );
        store.put('runs', { ...run, imported: true, importedTicketIds: tickets.map(t => t.id) });
        return { tickets, projectId: project.id };
      });
      // Importing the reviewed tickets is the owner agreeing the requirements: at L3 the project starts.
      const project = store.get('projects', imported.projectId);
      if (autonomyLevel(project) === 'L3' && app.autopilot.status(project.id)?.status !== 'running')
        try {
          return { tickets: imported.tickets, autopilot: app.autopilot.start(project.id) };
        } catch (error) {
          return { tickets: imported.tickets, autopilotError: error.message };
        }
      return { tickets: imported.tickets };
    }
    return NEXT;
  };
}

import { isProjectIdea } from '../../captures.mjs';
import { projectContext } from '../../planning.mjs';
import { choice, text, fail, id, now } from '../../store.mjs';
import { NEXT } from './next.mjs';

// Captured ideas: create, convert to a ticket, or create a project.
// Returns NEXT when no route in this group matches.
export function createCapturesRoutes(app) {
  const { store, projectPath } = app;
  return async function capturesRoutes(method, path, body) {
    if (method === 'POST' && path === '/api/captures') {
      const workspace = choice(body.workspace, ['work', 'personal'], 'workspace');
      const projectId = body.projectId ? text(body.projectId, 'Project ID', 100, true) : null;
      if (projectId && store.get('projects', projectId).workspace !== workspace)
        throw fail('Choose a project in the capture’s workspace.');
      return store.put('captures', {
        id: id(),
        workspace,
        projectId,
        intent: 'ticket',
        text: text(body.text, 'Idea', 8000, true),
        ticketId: null,
        createdAt: now()
      });
    }
    const captureMatch = path.match(/^\/api\/captures\/([^/]+)\/convert$/);
    if (method === 'POST' && captureMatch)
      return store.atomic(() => {
        const capture = store.get('captures', captureMatch[1]);
        if (capture.ticketId || capture.createdProjectId) throw fail('This idea has already been converted.', 409);
        if (isProjectIdea(capture)) throw fail('This is a new-project idea. Create its project first.');
        const project = store.get('projects', text(body.projectId || capture.projectId || '', 'Project ID', 100, true));
        if (capture.projectId && capture.projectId !== project.id)
          throw fail('This idea belongs to a specific project. Create its ticket in that project.', 409);
        if (project.workspace !== capture.workspace)
          throw fail('Keep this idea in its original Work or Personal workspace.', 403);
        const ticket = store.newTicket(project, {
          title: body.title || capture.text.split('\n')[0].slice(0, 200),
          requirements: capture.text,
          provider: null,
          captureId: capture.id
        });
        store.put('captures', { ...capture, projectId: project.id, ticketId: ticket.id, convertedAt: now() });
        return ticket;
      });
    const createProjectMatch = path.match(/^\/api\/captures\/([^/]+)\/create-project$/);
    if (method === 'POST' && createProjectMatch) {
      const folder = await projectPath(body.path);
      return store.atomic(() => {
        const capture = store.get('captures', createProjectMatch[1]);
        if (capture.ticketId || capture.createdProjectId) throw fail('This idea has already been converted.', 409);
        if (!isProjectIdea(capture)) throw fail('This capture belongs in a project’s ticket inbox.');
        const project = store.put('projects', {
          id: id(),
          name: text(
            body.name ?? (capture.proposedProjectName || capture.text.split('\n')[0].slice(0, 100)),
            'Project name',
            100,
            true
          ),
          workspace: capture.workspace,
          brief: text(body.brief ?? capture.text, 'Project brief'),
          context: projectContext(body.context),
          decisions: [],
          path: folder,
          sourceCaptureId: capture.id,
          createdAt: now(),
          updatedAt: now()
        });
        store.put('captures', {
          ...capture,
          intent: 'project',
          projectId: project.id,
          createdProjectId: project.id,
          convertedAt: now()
        });
        return project;
      });
    }
    return NEXT;
  };
}

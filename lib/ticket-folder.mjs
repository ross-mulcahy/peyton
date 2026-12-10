import { createWorkspace } from './ticket-workspace.mjs';

// Which folder a ticket's work happens in. A project with `isolation: 'ticket'`
// gives each ticket its own working copy (docs/design/ticket-workspaces.md);
// otherwise every ticket shares the project folder, as before.

export const isolationModes = ['shared', 'ticket'];

/** @param {unknown} value */
export function validateIsolation(value) {
  if (value === undefined || value === null || value === '') return 'shared';
  if (!isolationModes.includes(/** @type {string} */ (value)))
    throw Object.assign(new Error('Invalid work isolation.'), { status: 400 });
  return /** @type {'shared' | 'ticket'} */ (value);
}

export const isolated = project => project?.isolation === 'ticket' && Boolean(project.path);

/** Whether a ticket's work lives in its own copy right now. */
export const hasWorkspace = ticket => ticket?.workCopy?.status === 'active' && Boolean(ticket.workCopy.path);

/**
 * The project as a ticket's runs, checks and review should see it: the same
 * project, with its folder (and the grants and signing tied to that folder)
 * pointed at the ticket's working copy. Unchanged for shared tickets.
 */
export function ticketView(project, ticket) {
  if (!project?.path || !hasWorkspace(ticket)) return project;
  const path = ticket.workCopy.path;
  return {
    ...project,
    path,
    projectFolder: project.path,
    ...(project.folderAccess?.path === project.path ? { folderAccess: { ...project.folderAccess, path } } : {}),
    ...(project.signing?.projectPath === project.path ? { signing: { ...project.signing, projectPath: path } } : {})
  };
}

/**
 * Make a ticket's working copy if its project isolates tickets and it has none
 * yet. Builds on a prerequisite's copy when that prerequisite is not accepted.
 * Returns the workspace record to save on the ticket, or null.
 * @param {{ dataDir: string, project: any, ticket: any, tickets: any[], limits?: { files: number, bytes: number } }} options
 */
export async function prepareWorkspace({ dataDir, project, ticket, tickets, limits }) {
  if (!isolated(project) || ticket.workCopy) return null;
  const open = (ticket.dependencies ?? [])
    .map(id => tickets.find(other => other.id === id))
    .filter(other => other && other.status !== 'done' && hasWorkspace(other));
  if (open.length > 1)
    throw Object.assign(
      new Error(
        `This ticket builds on ${open.length} tickets that are not accepted yet. Accept all but one of them first, so its working copy has one starting point.`
      ),
      { status: 409 }
    );
  const created = await createWorkspace({
    dataDir,
    projectId: project.id,
    ticketId: ticket.id,
    folder: project.path,
    source: open[0]?.workCopy.path ?? project.path,
    basedOn: open[0]?.id ?? null,
    limits
  });
  return { mode: 'ticket', status: 'active', ...created };
}

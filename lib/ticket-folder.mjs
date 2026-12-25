import { prerequisites } from './planning.mjs';
import { verifiedForDependents } from './autonomy.mjs';
import {
  assertTree,
  applyWorkspace,
  createWorkspace,
  revertWorkspace,
  workspacePaths,
  workspacePresent
} from './ticket-workspace.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { activePermissions } from './project-permissions.mjs';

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
    // A copy is still this project. Carry only grants that are currently valid
    // for its original folder, never revoked/foreign grants or an old folder.
    permissions:
      ticket.workCopy.folder === project.path
        ? activePermissions(project).map(grant => ({ ...grant, projectPath: path }))
        : [],
    ...(project.folderAccess?.path === project.path ? { folderAccess: { ...project.folderAccess, path } } : {}),
    ...(project.signing?.projectPath === project.path ? { signing: { ...project.signing, projectPath: path } } : {})
  };
}

/**
 * Make a ticket's working copy if its project isolates tickets and it has none
 * yet. Builds on a prerequisite's copy when that prerequisite is not accepted.
 * Returns the workspace record to save on the ticket, or null.
 * @param {{ dataDir: string, project: any, ticket: any, tickets: any[], app?: object & {sourceControl?: {recoveredSource?: (project:object,dir:string)=>Promise<string|undefined>}}, limits?: { files: number, bytes: number } }} options
 */
export async function prepareWorkspace({ dataDir, project, ticket, tickets, limits, app }) {
  if (hasWorkspace(ticket)) {
    if (
      !(await workspacePresent({ dataDir, projectId: project.id, ticketId: ticket.id, folder: project.path })) ||
      (project.goalProject &&
        ticket.workCopy.path !== workspacePaths(dataDir, project.id, ticket.id, project.path).tree) ||
      (ticket.workCopy.folder && ticket.workCopy.folder !== project.path)
    )
      throw Object.assign(
        new Error(
          "This ticket's working copy is missing or belongs to a different project folder. Reset the working copy to start again from the project folder."
        ),
        { status: 409 }
      );
    return null;
  }
  if (!isolated(project)) return null;
  const byId = new Map(tickets.map(t => [t.id, t]));
  const dependencies = prerequisites(ticket);
  const open = dependencies
    .map(id => byId.get(id))
    .filter(other => other && other.status !== 'done' && hasWorkspace(other));
  if (project.goalProject && ticket.goalRunId) {
    const base = open[0];
    const goalTree = base ? base.verified?.tree : project.initialTree;
    if (
      dependencies.length !== open.length ||
      open.length > 1 ||
      !/^[a-f0-9]{64}$/.test(goalTree) ||
      (base &&
        (base.projectId !== project.id ||
          !verifiedForDependents(base) ||
          base.goalRunId !== ticket.goalRunId ||
          base.workCopy.path !== workspacePaths(dataDir, project.id, base.id, project.path).tree))
    )
      throw Object.assign(new Error('Missing verified prerequisite for the build.'), { status: 409 });
    const created = await createWorkspace({
      dataDir,
      projectId: project.id,
      ticketId: ticket.id,
      folder: project.path,
      source: base?.workCopy.path ?? project.path,
      basedOn: base?.id ?? null,
      goalTree,
      limits
    });
    return { mode: 'ticket', status: 'active', folder: project.path, ...created };
  }
  for (const dependency of open) {
    if (dependency.verified?.tree) await assertTree(dependency.workCopy.path, dependency.verified.tree);
  }
  if (open.some(a => a.verified?.evidenceKey)) {
    const { assertAdopted } = await import('./evidence-reconciliation.mjs');
    for (const dependency of open.filter(a => a.verified?.evidenceKey)) await assertAdopted(app, project, dependency);
  }
  if (
    open.length > 1 &&
    app &&
    project.autonomy === 'L4' &&
    project.integration === true &&
    project.folderAccess?.mode === 'read-write' &&
    project.folderAccess.path === project.path
  ) {
    const { checkedPrerequisites } = await import('./integration-group.mjs');
    const source = await mkdtemp(join(tmpdir(), 'peyton-prerequisites-'));
    try {
      const fingerprint = await checkedPrerequisites(app, project, open, tickets, source);
      const created = await createWorkspace({
        dataDir,
        projectId: project.id,
        ticketId: ticket.id,
        folder: project.path,
        source,
        limits
      });
      return { mode: 'ticket', status: 'active', folder: project.path, ...created, combinedFingerprint: fingerprint };
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  }
  if (open.length > 1)
    throw Object.assign(
      new Error(
        `This ticket builds on ${open.length} tickets that are not accepted yet. Accept all but one of them first, so its working copy has one starting point.`
      ),
      { status: 409 }
    );
  if (!open.length && app?.sourceControl?.recoveredSource && project.autonomy === 'L4' && project.integration) {
    const dir = await mkdtemp(join(tmpdir(), 'peyton-stable-'));
    try {
      const stable = await app.sourceControl.recoveredSource(project, dir);
      if (stable) {
        const created = await createWorkspace({
          dataDir,
          projectId: project.id,
          ticketId: ticket.id,
          folder: project.path,
          source: dir,
          limits
        });
        return { mode: 'ticket', status: 'active', folder: project.path, ...created, stable };
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const created = await createWorkspace({
    dataDir,
    projectId: project.id,
    ticketId: ticket.id,
    folder: project.path,
    source: open[0]?.workCopy.path ?? project.path,
    basedOn: open[0]?.id ?? null,
    limits
  });
  return { mode: 'ticket', status: 'active', folder: project.path, ...created };
}

const conflictMessage = files =>
  `Peyton applied nothing to the project folder: ${files.length === 1 ? 'this file has' : 'these files have'} changed there since this ticket's working copy was made: ${files.slice(0, 20).join(', ')}${files.length > 20 ? ` and ${files.length - 20} more` : ''}. Reset the ticket's working copy to rebuild it on the current folder, or put those files back.`;

/**
 * Accept a ticket that has its own working copy: apply its changes to the
 * project folder, then run `commit` (the store update). If the store update
 * fails, the folder is put back. Tickets without a copy just run `commit`.
 * @template T
 * @param {{ dataDir: string, project: any, ticket: any, commit: (applied: null | { appliedAt: string, files: number }) => T }} options
 * @returns {Promise<{ saved: T, applied: null | { appliedAt: string, files: number } }>}
 */
export async function acceptWithCopy({ dataDir, project, ticket, commit }) {
  if (!hasWorkspace(ticket)) return { saved: commit(null), applied: null };
  const ids = {
    dataDir,
    projectId: project.id,
    ticketId: ticket.id,
    target: project.path,
    expectedTree: ticket.verified?.tree
  };
  if (ticket.workCopy.folder && ticket.workCopy.folder !== project.path)
    throw Object.assign(
      new Error(
        "The project folder changed since this ticket's working copy was made. Reset the working copy before accepting."
      ),
      { status: 409 }
    );
  if (!(await workspacePresent({ ...ids, folder: project.path })))
    throw Object.assign(
      new Error("This ticket's working copy is missing (for example after restoring a backup). Reset it and rebuild."),
      { status: 409 }
    );
  if (applying)
    throw Object.assign(new Error('Another ticket is being applied. Try again in a moment.'), { status: 409 });
  applying = true;
  try {
    return await applyAndCommit(ids, commit);
  } finally {
    applying = false;
  }
}
let applying = false;
async function applyAndCommit(ids, commit) {
  const result = await applyWorkspace(ids);
  if (result.status === 'conflict')
    throw Object.assign(new Error(conflictMessage(result.conflicts)), { status: 409, conflicts: result.conflicts });
  const applied = { appliedAt: result.appliedAt, files: result.changes.length };
  try {
    return { saved: commit(applied), applied };
  } catch (error) {
    if (result.changes.length) await revertWorkspace(ids);
    throw error;
  }
}

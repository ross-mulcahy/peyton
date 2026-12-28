import { lstat } from 'node:fs/promises';
import { inspectAdoption } from '../../adoption.mjs';
import { defaultAutonomy } from '../../autonomy.mjs';
import { folderGrant } from '../../folder-access.mjs';
import { projectContext } from '../../planning.mjs';
import { choice, fail, id, now, text } from '../../store.mjs';
import { NEXT } from './next.mjs';

function knowledge(report) {
  return projectContext({
    goals: ['Suggested first tickets for the existing project', ...report.proposals].join('\n'),
    constraints: [
      'Use separate ticket copies. Keep local settings and private files out of changes.',
      ...report.risks
    ].join('\n'),
    references: [
      'Local source inventory at adoption. File names are evidence only. No tests were run.',
      report.languages.map(({ name, count }) => name + ' (' + count + ')').join(', '),
      ...report.architecture.map(({ label, paths }) => label + ' · ' + paths.join(', ')),
      'Entry points · ' + (report.entrypoints.join(', ') || 'none identified'),
      'Documentation · ' + (report.documents.join(', ') || 'none identified'),
      'Test files (' + report.testCount + ') · ' + (report.tests.join(', ') || 'none identified')
    ].join('\n')
  });
}

// Folders have been canonicalized. Keep roots and their descendants out
// of the other Space, including between inspection and saving a project.
export function checkAdoptionBoundary(store, path, workspace, adopting = false) {
  if (!path) return;
  for (const other of store.all('projects')) {
    if (!other.path || other.deletedAt || other.workspace === workspace || (!adopting && !other.adoption)) continue;
    if (path === other.path || path.startsWith(other.path + '/') || other.path.startsWith(path + '/'))
      throw fail('Use a folder separate from projects in the other Space.', 409);
  }
}

export function createAdoptionRoutes(app) {
  return async function adoptionRoutes(method, route, body) {
    if (method !== 'POST' || !['/api/adoption/inspect', '/api/adoption'].includes(route)) return NEXT;
    const workspace = choice(body.workspace, ['personal', 'work'], 'Space');
    const folder = text(body.path, 'Project folder', 2000, true);
    const path = await app.projectPath(folder);
    if (!path || !(await lstat(folder)).isDirectory())
      throw fail('Choose a project folder directly, without a symbolic link.');
    const ensureNew = () => {
      checkAdoptionBoundary(app.store, path, workspace, true);
      if (app.store.all('projects').some(project => project.path === path && !project.deletedAt))
        throw fail('This folder already belongs to a project.', 409);
    };
    ensureNew();
    const profile = await inspectAdoption(path, app.dataDir, workspace).catch(error => {
      if (error.status) throw error;
      throw fail('Peyton could not safely read this project. Check local access and try again.', 409);
    });
    ensureNew();
    if (route === '/api/adoption/inspect') return profile;
    if (profile.fingerprint !== body.fingerprint || (await app.projectPath(folder)) !== path)
      throw fail('The project, folder or Space changed. Inspect it again before adopting.', 409);
    ensureNew();
    const selection = body.proposalIndexes ?? [];
    if (
      !Array.isArray(selection) ||
      selection.length > profile.drafts.length ||
      new Set(selection).size !== selection.length ||
      !selection.every(i => Number.isSafeInteger(i) && i >= 0 && i < profile.drafts.length)
    )
      throw fail('Choose distinct tickets from the current preview.');
    const createdAt = now();
    // Adoption never initializes a repository, runs a manifest, contacts a
    // provider, or grants ongoing write access to the owner's source.
    return app.store.atomic(() => {
      const project = app.store.put('projects', {
        id: id(),
        workspace,
        path,
        name: text(body.name ?? profile.name, 'Project name', 100, true),
        brief: text(body.brief ?? '', 'Project brief'),
        adoption: { ...profile, inspectedAt: createdAt },
        context: knowledge(profile),
        decisions: [],
        folderAccess: folderGrant(null, path, 'read-only'),
        testProfile: null,
        documentation: [],
        autonomy: defaultAutonomy,
        runTimeLimitMinutes: null,
        isolation: 'ticket',
        createdAt,
        updatedAt: createdAt
      });
      for (const i of selection) app.store.newTicket(project, { ...profile.drafts[i], provider: null });
      return project;
    });
  };
}

import { createAdoptionRoutes } from './routes/adoption.mjs';
import { fail } from '../store.mjs';
import { createAppCheckRoutes } from './routes/app-checks.mjs';
import { NEXT } from './routes/next.mjs';
import { createSystemRoutes } from './routes/system.mjs';
import { createWorkspaceRoutes } from './routes/workspace.mjs';
import { createCapturesRoutes } from './routes/captures.mjs';
import { createFilesRoutes } from './routes/files.mjs';
import { createDecisionsRoutes } from './routes/decisions.mjs';
import { createSettingsRoutes } from './routes/settings.mjs';
import { createProjectsRoutes } from './routes/projects.mjs';
import { createTicketsRoutes } from './routes/tickets.mjs';
import { createRunsRoutes } from './routes/runs.mjs';

// Route groups are tried in this order, which matches the original single route
// list. Order matters: some paths match more than one pattern, and the guard
// that blocks writes during backup or restore sits inside the system group.
export function createApi(app) {
  const groups = [
    createSystemRoutes,
    createWorkspaceRoutes,
    createCapturesRoutes,
    createFilesRoutes,
    createDecisionsRoutes,
    createSettingsRoutes,
    createAdoptionRoutes,
    createProjectsRoutes,
    createAppCheckRoutes,
    createTicketsRoutes,
    createRunsRoutes
  ].map(create => create(app));
  return async function api(method, path, body) {
    for (const group of groups) {
      const result = await group(method, path, body);
      if (result !== NEXT) return result;
    }
    throw fail('Route not found.', 404);
  };
}

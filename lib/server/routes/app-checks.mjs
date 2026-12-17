import { setTestingPolicy, testingPolicy } from '../../testing-permission.mjs';
import { candidateBundle } from '../../integration-group.mjs';
import { fail } from '../../store.mjs';
import { NEXT } from './next.mjs';
export function createAppCheckRoutes(app) {
  return async (method, path, body) => {
    const scope = path.match(/^\/api\/tickets\/([^/]+)\/app-connector\/testing$/);
    if (scope) {
      const ticketId = scope[1];
      if (method === 'POST' && body?.enabled === false) return setTestingPolicy(app, ticketId, body);
      const t = app.store.get('tickets', ticketId),
        p = app.store.get('projects', t.projectId);
      const copy = app.store.get('local_settings', 'working-copy:' + ticketId);
      const policy = testingPolicy(app.store, p, t, copy);
      if (!policy.eligible) throw fail('Finish the signed permission checks before approving access.', 409);
      await candidateBundle(app, p.id, copy.preparation.bundle.key);
      if (method === 'GET') return { ...policy, build: copy.preparation.bundle.build };
      if (method === 'POST' && body?.enabled === true) return setTestingPolicy(app, ticketId, body);
      throw fail('Invalid testing request.');
    }
    const retryMatch = path.match(/^\/api\/tickets\/([^/]+)\/app-connector\/(retry-preview|retry)$/);
    if (method === 'GET' && retryMatch?.[2] === 'retry-preview') return app.appChecks.retryPreview(retryMatch[1]);
    if (method === 'POST' && retryMatch?.[2] === 'retry') return app.appChecks.retry(retryMatch[1], body);
    const match = path.match(/^\/api\/tickets\/([^/]+)\/app-connector(\/(?:preview|save-as-preview))?$/);
    if (method === 'GET' && match?.[2]) return app.appChecks.preview(match[1], match[2] === '/save-as-preview');
    if (method === 'POST' && match && !match[2]) return app.appChecks.approve(match[1], body);
    return NEXT;
  };
}

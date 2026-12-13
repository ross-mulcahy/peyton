import { NEXT } from './next.mjs';
export function createAppCheckRoutes(app) {
  return async (method, path, body) => {
    const retryMatch = path.match(/^\/api\/tickets\/([^/]+)\/app-connector\/(retry-preview|retry)$/);
    if (method === 'GET' && retryMatch?.[2] === 'retry-preview') return app.appChecks.retryPreview(retryMatch[1]);
    if (method === 'POST' && retryMatch?.[2] === 'retry') return app.appChecks.retry(retryMatch[1], body);
    const match = path.match(/^\/api\/tickets\/([^/]+)\/app-connector(\/(?:preview|save-as-preview))?$/);
    if (method === 'GET' && match?.[2]) return app.appChecks.preview(match[1], match[2] === '/save-as-preview');
    if (method === 'POST' && match && !match[2]) return app.appChecks.approve(match[1], body);
    return NEXT;
  };
}

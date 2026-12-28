import { captureTemplate } from '../../icloud.mjs';
import { fail } from '../../store.mjs';
import { NEXT } from './next.mjs';
import { meteredProviders, workerProviders } from '../../providers.mjs';

// Provider policies, connections, Context7, iCloud and backups.
// Returns NEXT when no route in this group matches.
export function createSettingsRoutes(app) {
  const { hasActive, store, settings, resetCodexConnection, connections, backups, maintain } = app;
  return async function settingsRoutes(method, path, body) {
    if (method === 'POST' && path === '/api/provider-policies') {
      // An unstarted authentication check may be revoked; dispatch rechecks the
      // policy before it launches. A worker already running retains its policy.
      if (app.active.size || app.context7?.busy)
        throw fail('Finish or cancel the active run before changing provider permissions.', 409);
      const policies = {};
      for (const workspace of ['work', 'personal']) {
        const values = body[workspace];
        if (
          !Array.isArray(values) ||
          values.length > workerProviders.length ||
          new Set(values).size !== values.length ||
          values.some(provider => !workerProviders.includes(provider))
        )
          throw fail('Choose supported providers separately for Work and Personal.');
        policies[workspace] = [...values];
      }
      store.atomic(() => {
        for (const workspace of ['work', 'personal'])
          store.put('workspace_policies', { id: workspace, providers: policies[workspace] });
      });
      return { providerPolicies: policies };
    }
    if (method === 'POST' && path === '/api/connections/context7') {
      await settings;
      if (hasActive() || app.context7.busy) throw fail('Finish active work before changing Context7 settings.', 409);
      await (await settings).saveContext7(body);
      return app.context7.status();
    }
    if (method === 'POST' && path === '/api/context7/policies') {
      await settings;
      if (hasActive()) throw fail('Finish active work before changing Context7 permissions.', 409);
      return app.context7.savePolicies(body);
    }
    if (method === 'POST' && path === '/api/context7/clear') {
      await settings;
      return app.context7.clear();
    }
    const docsMatch = path.match(/^\/api\/projects\/([^/]+)\/documentation$/);
    if (method === 'POST' && docsMatch) {
      await settings;
      if (hasActive()) throw fail('Finish active work before fetching project documentation.', 409);
      const project = store.get('projects', docsMatch[1]);
      const documents = await app.context7.lookup(project.workspace, project.documentation);
      return {
        documents,
        message: `${documents.length} documentation excerpt(s) ready for future runs. ${documents.filter(d => d.cache === 'miss').length} external request(s).`
      };
    }
    if (method === 'POST' && path === '/api/connections/anthropic/models')
      return (await settings).anthropicModels(body);
    const apiConnection = path.match(/^\/api\/connections\/([a-z]+)(\/check)?$/);
    if (method === 'POST' && apiConnection && meteredProviders.includes(apiConnection[1]))
      return apiConnection[2]
        ? (await settings).check(apiConnection[1])
        : (await settings).save(body, apiConnection[1]);
    if (method === 'POST' && path === '/api/connections/codex/check') {
      resetCodexConnection();
      return (await connections()).codex;
    }
    if (method === 'GET' && path === '/api/icloud') {
      await app.cloud.checkDrive();
      return app.cloud.status();
    }
    if (method === 'POST' && path === '/api/icloud') return app.cloud.configure(body);
    if (method === 'POST' && path === '/api/icloud/scan') return app.cloud.scan();
    if (method === 'POST' && path === '/api/icloud/backup') return app.cloud.backupNow();
    if (method === 'GET' && path === '/api/icloud/template') return Buffer.from(captureTemplate);
    if (method === 'GET' && path === '/api/backups') return { backups: await backups.list() };
    if (method === 'POST' && path === '/api/backups') return maintain(() => backups.save());
    if (method === 'POST' && path === '/api/backups/preview') return backups.preview(body.backup);
    if (method === 'POST' && path === '/api/backups/restore') {
      if (body.confirm !== true) throw fail('Confirm that this backup should replace the current workspace.');
      return maintain(() => backups.restore(body.token));
    }
    const backupMatch = path.match(/^\/api\/backups\/([a-f0-9-]{36})\/download$/i);
    if (method === 'GET' && backupMatch) return backups.read(backupMatch[1]);
    return NEXT;
  };
}

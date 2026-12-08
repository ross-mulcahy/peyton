import { id, now, text, choice, fail } from './store.mjs';
export const capabilities = ['app-testing', 'authenticated-testing', 'external-changes'];
// These grants express owner-authorized scope, not credentials or OS entitlements.
export function activePermissions(project) {
  return (project.permissions ?? []).filter(
    grant => grant.status === 'approved' && grant.projectId === project.id && grant.projectPath === (project.path || '')
  );
}
export function permissionContext(project, type = 'execute') {
  return activePermissions(project).map(({ id, capability, resource, actions, limits, approvedAt }) => ({
    id,
    capability,
    resource,
    actions,
    limits,
    approvedAt,
    executable: type === 'execute'
  }));
}
export function grantPermission(project, input) {
  if (input.approve !== true) throw fail('Explicitly approve the resource and permitted actions.');
  if (activePermissions(project).length >= 16)
    throw fail('Revoke an unused permission before adding another (16 active maximum).');
  const capability = choice(input.capability, capabilities, 'project capability');
  const resource = text(input.resource, 'Resource', 200, true),
    limits = text(input.limits ?? '', 'Limits', 2000, true);
  if (!Array.isArray(input.actions) || !input.actions.length || input.actions.length > 8)
    throw fail('List 1–8 specific permitted actions.');
  const actions = [...new Set(input.actions.map(action => text(action, 'Permitted action', 160, true)))];
  if (
    activePermissions(project).some(
      g =>
        g.capability === capability &&
        g.resource === resource &&
        JSON.stringify(g.actions) === JSON.stringify(actions) &&
        g.limits === limits
    )
  )
    throw fail('This permission is already approved.', 409);
  const grant = {
    id: id(),
    projectId: project.id,
    projectPath: project.path || '',
    capability,
    resource,
    actions,
    limits,
    status: 'approved',
    approvedAt: now(),
    approvedBy: 'owner'
  };
  if (JSON.stringify([...permissionContext(project), grant]).length > 8000)
    throw fail('Keep the project’s active permissions concise (8 KB maximum).');
  return grant;
}
export function assertProjectPermission(project, request) {
  const grant = activePermissions(project).find(g => g.id === request.permissionId);
  if (
    !grant ||
    grant.capability !== request.capability ||
    grant.resource !== request.resource ||
    !Array.isArray(request.actions) ||
    !request.actions.length ||
    request.actions.some(a => !grant.actions.includes(a))
  )
    throw fail(
      'This resource and action are not approved for this project. Ask the owner for a specific project permission.',
      403
    );
  return grant;
}

// These ask the owner to inspect/administer Peyton's own state, not for consent
// or an observation from the external app. Route them to a decision review.
export function permissionAdministrationQuestion(question) {
  const value = String(question).normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'");
  const subject = /project(?:'s)? permissions?|permissions? (?:list|record|entry|grant)/.test(value);
  return (
    subject &&
    (/\b(?:can|could|would) you (?:please )?(?:check|find|look up|record|add|save)\b/.test(value) ||
      /^(?:please )?(?:check|find|look up|record|add|save)\b/.test(value) ||
      /\b(?:does|is|are)\b[\s\S]*\b(?:show|list|listed|contain|saved|recorded|approved|present|missing)\b/.test(value))
  );
}

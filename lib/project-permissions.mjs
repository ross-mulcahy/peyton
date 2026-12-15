import { id, now, text, choice, fail } from './store.mjs';
export const capabilities = ['app-testing', 'authenticated-testing', 'external-changes'];
// Saved only through the owner's one-click Allow for one supplied file (grantFileRead),
// never proposed by a worker or a review, so it is not in `capabilities`.
export const FILE_READ = 'file-read';
export const grantCapabilities = [...capabilities, FILE_READ];
export const FILE_READ_LIMITS =
  'Read-only. This one file only: not its folder or any other file. Peyton never changes, moves or deletes it. Anything made from it stays in the project folder under the project’s usual rules.';
// These grants express owner-authorized scope, not credentials or OS entitlements.
export function activePermissions(project) {
  return (project.permissions ?? []).filter(
    grant => grant.status === 'approved' && grant.projectId === project.id && grant.projectPath === (project.path || '')
  );
}
// Reusing precisely scoped saved consent is not a new authorization. Limits must
// match verbatim; broader or differently qualified requests still need the owner.
export function coveringPermission(project, request) {
  if (
    !request ||
    !capabilities.includes(request.capability) ||
    !Array.isArray(request.actions) ||
    !request.actions.length
  )
    return null;
  return (
    activePermissions(project).find(
      grant =>
        grant.capability === request.capability &&
        grant.resource === request.resource &&
        grant.limits === request.limits &&
        request.actions.every(action => grant.actions.includes(action))
    ) ?? null
  );
}
// Only an additional, owner-approved grant may be adopted by already queued
// plans. Replacements, revocations and other project changes still need review.
export function permissionAdded(before, after) {
  const previous = before.permissions ?? [],
    current = after.permissions ?? [];
  const context = project => ({ ...project, permissions: undefined, updatedAt: undefined });
  const added = current.at(-1);
  return (
    current.length === previous.length + 1 &&
    JSON.stringify(current.slice(0, -1)) === JSON.stringify(previous) &&
    JSON.stringify(context(before)) === JSON.stringify(context(after)) &&
    !previous.some(grant => grant.id === added.id) &&
    added.approvedBy === 'owner' &&
    activePermissions(after).some(grant => grant.id === added.id)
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
/**
 * A read-only grant for exactly one owner-supplied file, after checkOwnerFile.
 * An earlier grant for the same path is revoked, so one path has one recorded version.
 * @param {any} project
 * @param {{ path: string, size: number, sha256: string }} file
 * @param {{ ticketId: string, reviewId: string }} source
 */
export function grantFileRead(project, file, { ticketId, reviewId }) {
  const earlier = activePermissions(project).filter(g => g.capability === FILE_READ && g.resource === file.path);
  if (activePermissions(project).length - earlier.length >= 16)
    throw fail('Revoke an unused permission before adding another (16 active maximum).');
  const at = now();
  for (const grant of earlier)
    Object.assign(grant, {
      status: 'revoked',
      revokedAt: at,
      revokedReason: 'Replaced by a newer approval of this file.'
    });
  return {
    id: id(),
    projectId: project.id,
    projectPath: project.path || '',
    capability: FILE_READ,
    resource: file.path,
    actions: ['read'],
    limits: FILE_READ_LIMITS,
    file: { size: file.size, sha256: file.sha256 },
    status: 'approved',
    approvedAt: at,
    approvedBy: 'owner',
    approvedVia: 'one_click_file',
    sourceTicketId: ticketId,
    sourceReviewId: reviewId
  };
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

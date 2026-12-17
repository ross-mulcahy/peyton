// Host-only permission. Neither project worker permissions nor an HTTP
// comparison request can substitute for an active, matching L4 mission.
import { runtimeRegistration } from './inbox-runtime.mjs';
import { digest } from './blocker-plan.mjs';
import { activeSigning } from './code-signing.mjs';
import { inboxProtocol } from './inbox-adapter.mjs';
import { missionBudgetAllows, outcomeScope } from './mission-budget.mjs';
import { fail, id, now } from './store.mjs';

const key = project => 'l4-inbox:' + project.id;
const protocol = digest(inboxProtocol);
function scope(project) {
  const signing = activeSigning(project);
  if (
    project.autonomy !== 'L4' ||
    project.isolation !== 'ticket' ||
    !project.path ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    !project.testProfile?.enabled ||
    !project.testProfile.sources?.includes('App.swift') ||
    signing?.bundle !== 'build/Peyton Mail.app' ||
    signing.identityKind !== 'apple-development' ||
    signing.approvedBy !== 'owner' ||
    !signing.identitySha1 ||
    signing.entitlements
  )
    return;
  return digest([
    'read-only-inbox-v2',
    project.id,
    project.workspace,
    project.path,
    project.folderAccess,
    signing,
    project.testProfile,
    protocol
  ]);
}
export function inboxPolicy(project, settings) {
  const binding = scope(project);
  const record = settings.find(s => s.id === key(project));
  if (!binding && !record?.enabled) return;
  const enabled = Boolean(
    binding && record?.enabled && record.binding === binding && record.approvedBy === 'owner' && record.version
  );
  return {
    projectId: project.id,
    enabled,
    runtime: enabled ? record.runtime : null,
    available: !!binding,
    version: record?.version ?? null,
    stale: !!record?.enabled && !enabled
  };
}
export function setInboxPolicy(app, project, body) {
  const previous = inboxPolicy(project, app.store.all('local_settings'));
  if (
    !previous ||
    previous.version !== body.version ||
    body.expectedUpdatedAt !== project.updatedAt ||
    typeof body.enabled !== 'boolean'
  )
    throw fail('Refresh this project before changing authenticated testing.', 409);
  const mission = app.autopilot.status(project.id);
  if (
    body.enabled &&
    (!previous.available ||
      body.approve !== true ||
      mission?.status === 'running' ||
      app.hasActive() ||
      app.maintenance)
  )
    throw fail('Approve read-only testing on an idle signed L4 project.', 409);
  const record = {
    id: key(project),
    projectId: project.id,
    binding: scope(project),
    runtime: body.enabled ? (runtimeRegistration(app, project)?.digest ?? null) : null,
    enabled: body.enabled,
    version: id(),
    approvedBy: 'owner',
    updatedAt: now()
  };
  app.store.put('local_settings', record);
  if (!body.enabled && mission?.checkingInbox) app.active.get(mission.runId)?.abort();
  return inboxPolicy(project, [record]);
}
export function allowsInbox(policy, mission, project, ticketId) {
  return (
    !!policy?.enabled &&
    !mission?.offlineRecovery &&
    policy.projectId === project.id &&
    !!policy.version &&
    mission?.inboxPolicy === policy.version &&
    mission.projectId === project.id &&
    mission.status === 'running' &&
    mission.level === 'L4' &&
    project.autonomy === 'L4' &&
    mission.scope === outcomeScope(project) &&
    mission.ticketIds.includes(ticketId) &&
    !mission.trial &&
    !mission.heldOnly &&
    !mission.recovery &&
    !mission.conflictRepair
  );
}
export function assertInboxMission(app, project, ticket, mission) {
  const state = app.autopilot.status(project.id);
  if (
    state?.runId !== mission.runId ||
    state?.checkingInbox !== ticket.id ||
    !allowsInbox(inboxPolicy(project, app.store.all('local_settings')), state, project, ticket.id) ||
    !missionBudgetAllows(state, app.store.all('runs'))
  )
    throw fail('Authenticated comparison is no longer authorized.', 409);
}

// Never retry an interrupted or failed live comparison in the background.
// A successful pair can cover the same approved inputs for the next day.
export function priorInboxResult(receipt, version, clock = Date.now()) {
  if (!receipt) return;
  if (!receipt.passed) return 'held';
  if (receipt.policy !== version) return;
  const age = clock - Date.parse(receipt.at);
  if (
    age >= 0 &&
    age < 86400000 &&
    receipt.builds?.length === 2 &&
    receipt.builds.every(b => b.state === 'rendered') &&
    receipt.builds[0].cdhash &&
    receipt.builds[0].cdhash !== receipt.builds[1].cdhash
  )
    return 'reused';
}

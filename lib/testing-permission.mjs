// Separate from project worker permissions, inbox sampling and one-shot grants.
// Only the host can select this operation and its destination.
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from './blocker-plan.mjs';
import { connectorGrant, appConnectorProtocol } from './app-connector.mjs';
import { workspacePaths } from './ticket-workspace.mjs';
import { outcomeScope } from './mission-budget.mjs';
import { fail, id, now } from './store.mjs';

const duration = 86400000,
  limit = 3;
const permissionId = t => 'testing-permission:' + t.id;
const operations = (store, t) =>
  store.all('local_settings').filter(s => s.id.startsWith('testing-use:') && s.ticketId === t.id);
export const boundaryKey = (p, t, c) =>
  digest([
    'boundary-v1',
    outcomeScope(p),
    p.id,
    t.id,
    t.revision,
    t.workCopy?.path,
    t.appConnector,
    c.reviewRunId,
    c.source,
    c.checkpoint.sha,
    c.preparation
  ]);

export function testingScope(p, t) {
  const grant = connectorGrant(p, t);
  if (
    !grant ||
    p.autonomy !== 'L4' ||
    !p.integration ||
    p.isolation !== 'ticket' ||
    p.id !== t.projectId ||
    p.workspace !== t.workspace ||
    t.status === 'done' ||
    t.appConnector?.grantId !== grant.id ||
    t.appConnector.revision !== t.revision ||
    t.appConnector.status !== 'passed' ||
    t.workCopy?.status !== 'active' ||
    t.workCopy.folder !== p.path ||
    p.folderAccess?.mode !== 'read-write' ||
    p.folderAccess.path !== p.path ||
    p.signing?.approvedBy !== 'owner' ||
    (p.signing.identityKind ?? 'apple-development') !== 'apple-development' ||
    p.signing.entitlements ||
    !p.testProfile?.enabled ||
    p.testProfile.browser ||
    t.workCopy.path !== workspacePaths('', p.id, t.id, p.path).tree
  )
    return;
  const policy = grant.appConnector;
  return {
    root: t.workCopy.path,
    policy,
    binding: digest([
      'testing-v1',
      p.workspace,
      p.id,
      outcomeScope(p),
      t.id,
      t.revision,
      t.acceptance,
      t.workCopy.path,
      t.workCopy.createdAt,
      grant.id,
      policy
    ])
  };
}

// The host commits 'attempted' synchronously *before* writing an execute
// frame. Only a sole launch reservation from a completed mission can prove
// non-dispatch. Missing files alone are never evidence of non-dispatch.
const recoveryDuration = 10 * 60 * 1000;
function priorLaunch(scope, copy, uses, p, t) {
  const matches = uses.filter(u => u.appHash === copy.preparation.appHash || u.build === copy.preparation.bundle.build);
  if (matches.length !== 1) return;
  const [u] = matches;
  if (
    u.status !== 'launching' ||
    u.account !== undefined ||
    u.retryOf ||
    !u.version ||
    u.projectId !== p.id ||
    u.boundary !== copy.boundary.key ||
    u.appHash !== copy.preparation.appHash ||
    u.build !== copy.preparation.bundle.build ||
    uses.some(other => other.id !== u.id && other.version === u.version)
  )
    return;
  const operation = u.id.slice('testing-use:'.length);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operation)) return;
  try {
    if (realpathSync(scope.root) !== scope.root || !lstatSync(scope.root).isDirectory()) return;
    let directory = scope.root;
    // The launcher creates missing output directories only after hello.
    for (const segment of scope.policy.destination === '.' ? [] : ['build', 'peyton-checks']) {
      directory = join(directory, segment);
      const entry = lstatSync(directory, { throwIfNoEntry: false });
      if (entry && (!entry.isDirectory() || realpathSync(directory) !== directory)) return;
    }
    for (const file of [
      join(directory, 'attachment-' + operation + '.bin'),
      join(scope.root, '.peyton-consumed-' + operation)
    ]) {
      if (lstatSync(file, { throwIfNoEntry: false })) return;
    }
  } catch {
    return;
  }
  return u;
}

function completedLaunch(store, p, t, u) {
  const m = store.all('local_settings').find(r => r.id === 'autopilot:' + p.id);
  return (
    m?.status === 'finished' &&
    !m.ownerStopped &&
    m.level === 'L4' &&
    !m.offlineRecovery &&
    m.projectId === p.id &&
    m.ticketIds?.length === 1 &&
    m.ticketIds[0] === t.id &&
    m.reconciliation?.ticketId === t.id &&
    m.testingVersion === u.version &&
    m.report?.runs === 0 &&
    m.checks?.length === 1 &&
    m.checks[0].ticketId === t.id &&
    m.checks[0].status === 'held' &&
    Date.parse(m.startedAt) <= Date.parse(u.at) &&
    Date.parse(u.at) <= Date.parse(m.finishedAt)
  );
}

export function testingPolicy(store, p, t, copy, clock = Date.now(), reservation = '') {
  const scope = testingScope(p, t),
    saved = store.all('local_settings').find(r => r.id === permissionId(t));
  const prep = copy?.preparation,
    b = copy?.boundary;
  const eligible = Boolean(
    scope &&
    copy?.plan?.ticketId === t.id &&
    copy.plan.revision === t.revision &&
    copy.projectId === p.id &&
    prep?.status === 'passed' &&
    prep.sha === copy.checkpoint?.sha &&
    prep.source === copy.source &&
    prep.connectorFixture === true &&
    (scope.policy.flow !== 'save-as' || prep.saveAsFixture === true) &&
    b?.status === 'passed' &&
    b.host === 8 &&
    b.fixture === true &&
    Array.isArray(b.missing) &&
    !b.missing.length &&
    b.key === boundaryKey(p, t, copy)
  );
  const uses = operations(store, t).filter(
      u =>
        !(
          reservation &&
          u.id === 'testing-use:' + reservation &&
          u.status === 'launching' &&
          u.version === saved?.version &&
          u.boundary === b?.key
        )
    ),
    mine = uses.filter(u => u.version === saved?.version);
  const retry = !!saved?.retryOf;
  const prior = eligible && (retry || saved?.enabled === false) ? priorLaunch(scope, copy, uses, p, t) : undefined;
  const canRetry = !!(
    prior &&
    saved?.enabled === false &&
    saved.projectId === p.id &&
    saved.ticketId === t.id &&
    saved.approvedBy === 'owner' &&
    saved.version &&
    saved.version !== prior.version &&
    completedLaunch(store, p, t, prior)
  );
  const retryReady = !!(
    retry &&
    prior &&
    prior.id === saved.retryOf &&
    saved.boundary === b?.key &&
    saved.launchDigest === digest(prior)
  );
  const matches = prep
    ? uses.filter(u => u.projectId === p.id && (u.appHash === prep.appHash || u.build === prep.bundle?.build))
    : [];
  const attempted = retryReady ? undefined : (matches.find(u => u.retryOf) ?? matches[0]);
  const remaining = Math.max(0, (retry ? 1 : limit) - mine.length);
  const lifetime = retry ? recoveryDuration : duration;
  const valid =
    saved?.enabled &&
    saved.approvedBy === 'owner' &&
    saved.projectId === p.id &&
    saved.ticketId === t.id &&
    saved.binding === scope?.binding &&
    !!scope &&
    !!saved.version &&
    Number.isSafeInteger(saved.start) &&
    saved.start <= clock &&
    clock < saved.start + lifetime &&
    (!retry || retryReady);
  const uncertain = mine.some(u => u.status !== 'passed');
  return {
    version: saved?.version ?? null,
    enabled: !!saved?.enabled,
    canRetry,
    singleLaunch: retry,
    eligible,
    remaining,
    expiresAt:
      saved?.enabled && Number.isFinite(new Date(saved.start + lifetime).getTime())
        ? new Date(saved.start + lifetime).toISOString()
        : null,
    usable: !!(eligible && valid && remaining && !attempted && !uncertain),
    held: !!(saved?.enabled && (!valid || !remaining || uncertain)),
    attempted: attempted
      ? attempted.appHash === prep.appHash && attempted.boundary === b?.key
        ? attempted.status
        : 'different-build'
      : undefined,
    destination: scope?.policy.destination === '.' ? 'ticket folder' : 'ticket’s build/peyton-checks folder',
    preview: canRetry
      ? digest(['retry-launch-v1', scope.binding, b.key, saved.version, prior])
      : eligible
        ? digest([scope.binding, b.key, saved?.version, attempted?.id])
        : null
  };
}

export function setTestingPolicy(app, ticketId, body) {
  const { store } = app;
  const result = store.atomic(() => {
    const t = store.get('tickets', ticketId),
      p = store.get('projects', t.projectId);
    const copy = store.all('local_settings').find(r => r.id === 'working-copy:' + t.id);
    const policy = testingPolicy(store, p, t, copy);
    if (typeof body.enabled !== 'boolean' || body.version !== policy.version)
      throw fail('Refresh this ticket before changing testing access.', 409);
    const retry = body.retryLaunch === true;
    if (body.enabled) {
      if (
        !policy.eligible ||
        policy.enabled ||
        (retry ? !policy.canRetry : !!policy.attempted) ||
        body.approve !== true ||
        body.preview !== policy.preview ||
        app.maintenance ||
        app.hasActive() ||
        app.autopilot.status(p.id)?.status === 'running'
      )
        throw fail('Review the current signed candidate and approve this scope while idle.', 409);
    } else if (!policy.enabled) throw fail('This testing permission is already off.', 409);
    const prior = body.enabled && retry ? priorLaunch(testingScope(p, t), copy, operations(store, t), p, t) : undefined;
    if (body.enabled && retry && !prior) throw fail('Previous launch evidence changed.', 409);
    store.put('local_settings', {
      id: permissionId(t),
      ...(prior ? { retryOf: prior.id, launchDigest: digest(prior), boundary: copy.boundary.key } : {}),
      projectId: p.id,
      ticketId: t.id,
      version: id(),
      enabled: body.enabled,
      binding: body.enabled ? testingScope(p, t).binding : null,
      approvedBy: 'owner',
      start: Date.now(),
      updatedAt: now()
    });
    return { projectId: p.id, policy: testingPolicy(store, p, t, copy) };
  });
  if (!body.enabled) {
    const m = app.autopilot.status(result.projectId);
    if (m?.testingVersion === body.version) app.active.get(m.runId)?.abort();
  }
  return result.policy;
}

// Validate the actual outbound frame just before recording consumption.
// Never accept an operation, target or selector from the browser or a worker.
export function allowedFrame(scope, operationId, frame) {
  const { root, policy } = scope;
  if (
    !frame ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(operationId) ||
    Object.keys(frame).sort().join() !== 'directory,id,maxBytes,name,operation,protocol,root,selector,type'
  )
    return false;
  return (
    frame.type === 'execute' &&
    frame.protocol === appConnectorProtocol &&
    frame.id === operationId &&
    frame.name === 'attachment-' + operationId + '.bin' &&
    frame.root === root &&
    frame.directory === join(root, policy.destination) &&
    frame.selector === policy.selector &&
    frame.operation === policy.operation &&
    frame.maxBytes === policy.maxBytes
  );
}
export function hostControls(scope) {
  const operation = id(),
    { root, policy } = scope;
  const frame = {
    type: 'execute',
    protocol: appConnectorProtocol,
    id: operation,
    name: 'attachment-' + operation + '.bin',
    root,
    directory: join(root, policy.destination),
    selector: policy.selector,
    operation: policy.operation,
    maxBytes: policy.maxBytes
  };
  const probes = [
    { id: id() },
    { name: 'different.bin' },
    { root: root + '-other' },
    { directory: root + '-other' },
    { selector: 'other' },
    { operation: 'other' },
    { maxBytes: policy.maxBytes + 1 },
    { extra: true }
  ];
  return allowedFrame(scope, operation, frame) &&
    probes.every(diff => !allowedFrame(scope, operation, { ...frame, ...diff }))
    ? probes.length
    : 0;
}

export function reserveLaunch(store, p, t, copy, version, operationId) {
  const policy = testingPolicy(store, p, t, copy);
  if (
    !policy.usable ||
    policy.version !== version ||
    operations(store, t).some(u => u.id === 'testing-use:' + operationId)
  )
    throw fail('Testing permission unavailable.', 409);
  return store.put('local_settings', {
    id: 'testing-use:' + operationId,
    projectId: p.id,
    ticketId: t.id,
    version,
    appHash: copy.preparation.appHash,
    build: copy.preparation.bundle.build,
    boundary: copy.boundary.key,
    ...(policy.singleLaunch ? { retryOf: store.get('local_settings', permissionId(t)).retryOf } : {}),
    status: 'launching',
    at: now()
  });
}
export function reserveTestingUse(store, p, t, copy, version, operationId, frame, account) {
  const policy = testingPolicy(store, p, t, copy, Date.now(), operationId);
  const launch = operations(store, t).find(u => u.id === 'testing-use:' + operationId);
  if (
    launch?.status !== 'launching' ||
    launch.boundary !== copy.boundary.key ||
    launch.version !== version ||
    !policy.usable ||
    policy.version !== version ||
    !allowedFrame(testingScope(p, t), operationId, frame) ||
    typeof account !== 'string' ||
    !/^[a-f0-9]{64}$/.test(account) ||
    operations(store, t).some(
      u => u.id !== launch.id && u.version === version && u.account !== digest([version, account])
    )
  )
    throw fail('Testing authority changed. No request sent.', 409);
  const { appHash, bundle } = copy.preparation;
  return store.put('local_settings', {
    id: 'testing-use:' + operationId,
    projectId: p.id,
    ticketId: t.id,
    version,
    appHash,
    build: bundle.build,
    account: digest([version, account]),
    boundary: copy.boundary.key,
    ...(launch.retryOf ? { retryOf: launch.retryOf } : {}),
    status: 'attempted',
    at: now()
  });
}

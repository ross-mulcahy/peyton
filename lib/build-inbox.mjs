import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { runtimeFiles, runtimeRegistration, withBuildProbe } from './inbox-runtime.mjs';
import { checkInboxBuild } from './authenticated-pair.mjs';
import { inboxPolicy, allowsInbox } from './inbox-policy.mjs';
import { missionBudgetAllows } from './mission-budget.mjs';
import { bundleIdentity } from './live-confirmation.mjs';
import { digest } from './blocker-plan.mjs';
import { now } from './store.mjs';

export const contentSummary =
  'Signed Gmail check passed on two real HTML emails at 360 and 900 pixels. Layout, basic accessible labels and return preview passed without Keychain interaction.';
const hold = () => {
  throw Error('Live check held.');
};

// All account use remains inside the signed diagnostic copy. The mission
// stores only fixed outcomes and build identifiers. Reserve each exact
// verification before the live call, including failures and interruptions.
export async function checkBuildInbox(app, root, project, tickets, report, signal) {
  const mission = app.autopilot?.status(project.id);
  if (
    !report.passed ||
    !mission?.buildInbox ||
    mission.status !== 'running' ||
    mission.offlineRecovery ||
    mission.trial ||
    mission.heldOnly ||
    mission.recovery ||
    mission.conflictRepair
  )
    return;
  const ids = tickets.map(t => t.id);
  if (ids.some(id => !mission.ticketIds.includes(id)) || (!ids.length && mission.scoped)) return;
  const build = report.checks.find(c => c.kind === 'native-smoke' && c.passed)?.nativeBuild;
  if (!build) return;
  const input = digest([project, tickets]);
  const key = digest([project.id, mission.buildInbox, ids, report.source?.sha256, report.targets?.sha256, build]);
  const receiptId = 'inbox-build:' + key;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(300000)]);
  const stop = () => controller.abort();
  const current = () => {
    combined.throwIfAborted();
    const state = app.autopilot.status(project.id);
    const policy = inboxPolicy(project, app.store.all('local_settings'));
    const checkIds = ids.length ? ids : [mission.ticketIds[0]];
    if (
      !state ||
      state.runId !== mission.runId ||
      state.buildInbox !== mission.buildInbox ||
      !checkIds.every(id => id && allowsInbox(policy, state, project, id)) ||
      policy.runtime !== mission.buildInbox ||
      app.closing ||
      app.queue.preferences().paused ||
      !missionBudgetAllows(state, app.store.all('runs')) ||
      digest([app.store.get('projects', project.id), ids.map(id => app.store.get('tickets', id))]) !== input
    )
      hold();
    const registration = runtimeRegistration(app, project);
    if (!registration || registration.digest !== mission.buildInbox) hold();
    return registration;
  };
  let state = 'unverified',
    reserved = false;
  const previous = app.store
    .all('local_settings')
    .findLast(
      r =>
        r.id.startsWith('inbox-build:') &&
        r.projectId === project.id &&
        r.id !== receiptId &&
        r.source &&
        r.source === report.source?.sha256 &&
        r.targets === report.targets?.sha256 &&
        r.state !== 'pending'
    );
  const record = (status, extra = {}) =>
    app.store.put('local_settings', {
      id: receiptId,
      projectId: project.id,
      missionId: mission.runId,
      ticketIds: ids,
      build,
      state: status,
      ...(previous
        ? { previousBuild: previous.build, previousState: previous.state, changedOutcome: previous.state !== status }
        : {}),
      at: now(),
      ...extra
    });
  const timer = setInterval(() => {
    try {
      current();
    } catch {
      stop();
    }
  }, 1000);
  timer.unref();
  try {
    const path = await realpath(root),
      registration = current();
    const prior = app.store.all('local_settings').find(r => r.id === receiptId);
    if (prior && prior.state !== 'rendered') hold();
    const identity = () => bundleIdentity({ path }, project.signing.bundle);
    const original = identity();
    if (original.build !== build) hold();
    state = 'unsupported';
    await withBuildProbe(path, project, build, registration, combined, async (item, temp, runtime) => {
      state = 'preflight';
      if ((await checkInboxBuild(item, temp, combined, 'offline')).state !== 'offline') hold();
      current();
      if (identity().sha256 !== original.sha256 || (await runtimeFiles(path)).digest !== runtime) hold();
      const proof = {
        runtime,
        source: report.source.sha256,
        targets: report.targets.sha256,
        bundle: original.sha256,
        cdhash: item.proof.cdhash
      };
      record('pending', proof);
      reserved = true;
      const result = await checkInboxBuild(item, temp, combined, randomBytes(32).toString('hex'));
      current();
      if (identity().sha256 !== original.sha256 || (await runtimeFiles(path)).digest !== runtime) hold();
      state = result.state;
      record(state, proof);
    });
  } catch {
    if (reserved || combined.aborted) state = 'interrupted';
  } finally {
    clearInterval(timer);
  }
  const passed = state === 'rendered';
  report.checks.push({
    kind: 'inbox-content',
    name: 'Real Gmail message rendering',
    nativeBuild: build,
    passed,
    state,
    ...(passed ? {} : { error: 'Signed Gmail content check incomplete (' + state + '). No automatic retry.' })
  });
  report.passed = passed;
  report.endedAt = now();
  const fresh = app.autopilot.status(project.id);
  if (fresh?.runId === mission.runId && fresh.status === 'running') {
    const check = {
      ticketId: ids[0] ?? null,
      ticketIds: ids,
      passed,
      contentChecked: passed,
      status: state,
      ...(previous && previous.state !== state ? { previousState: previous.state } : {}),
      perBuild: true,
      builds: [build],
      at: now()
    };
    app.store.put('local_settings', { ...fresh, inboxChecks: [...fresh.inboxChecks, check], updatedAt: now() });
  }
}

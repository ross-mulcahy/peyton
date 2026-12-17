import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { nativeContract, withNativePair } from './native-checks.mjs';
import { instrumentInbox, inboxProtocol } from './inbox-adapter.mjs';
import { digest } from './blocker-plan.mjs';
import { identify } from './build-comparison.mjs';
import { compose } from './integration.mjs';
import { sameCheck } from './native-evidence.mjs';
import { allowsInbox, assertInboxMission, inboxPolicy, priorInboxResult } from './inbox-policy.mjs';
import { grantPermission } from './project-permissions.mjs';
import { ticketView } from './ticket-folder.mjs';
import { passingChecks } from './verification.mjs';
import { fail, now, id } from './store.mjs';

const exec = promisify(execFile);
const key = id => 'authenticated-pair:' + id;
const changed = () => fail('The account check or its permission changed. Refresh the ticket.', 409);
export function inboxPermission(ticket, spec) {
  return {
    capability: 'authenticated-testing',
    resource: 'Peyton Mail · signed Gmail comparison · ' + ticket.id,
    actions: ['load_inbox', 'refresh', 'preview', 'render'],
    limits:
      'One pair of disposable signed builds. Use the saved Gmail account in the app only. Read-only load, refresh and preview up to six messages. Render two HTML messages at two widths and revisit the first. Disable Keychain interaction. No sending, mailbox changes, account changes, private content or credentials in results. Reviewed check ' +
      digest([spec, inboxProtocol])
  };
}
// One action-specific approval. It never grants access to project workers.
// Rotating the scope when a receipt is reserved prevents HTTP replay.
export function pairScope(project, ticket, request, settings) {
  const scope = digest(request);
  const receipt = settings.findLast(
    r =>
      r.id.startsWith('authenticated-pair:') &&
      r.projectId === project.id &&
      r.ticketId === ticket.id &&
      r.scope === scope
  );
  const approval = digest([
    project.id,
    project.path,
    project.updatedAt,
    ticket.id,
    ticket.updatedAt,
    scope,
    receipt?.id
  ]);
  return { approval, receipt };
}
function eligible(app, project, ticket) {
  if (
    !project ||
    ticket.projectId !== project.id ||
    ticket.deletedAt ||
    ticket.status !== 'review' ||
    ticket.condition ||
    ticket.workCopy?.status !== 'active' ||
    ticket.workCopy.folder !== project.path ||
    project.isolation !== 'ticket' ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    !ticket.phases.every(p => p.status === 'completed') ||
    ticket.executionBlocker ||
    ticket.liveConfirmation ||
    ticket.loopGuard ||
    ticket.appConnector ||
    ticket.questions?.some(q => !q.answer) ||
    !project.testProfile?.sources?.includes('App.swift')
  )
    return;
  const spec = nativeContract(app, project, ticket);
  if (
    spec?.identifier === 'local.peyton.mail' &&
    spec.appName === 'Peyton Mail' &&
    spec.edit.file !== 'App.swift' &&
    ticket.recoveryReceipt?.revision === ticket.revision &&
    ticket.recoveryReceipt?.runId === spec.runId
  )
    return spec;
}
export function authenticatedView(app, project, ticket, settings) {
  const spec = eligible(app, project, ticket);
  if (!spec) return;
  const request = inboxPermission(ticket, spec);
  const { approval, receipt } = pairScope(project, ticket, request, settings);
  return {
    approval,
    last: receipt && {
      at: receipt.at,
      builds: receipt.builds.map(({ build, state }) => ({ build, state })),
      passed: receipt.passed
    }
  };
}

const states = new Set([
  'unsafe',
  'interaction-required',
  'access-denied',
  'no-account',
  'keychain-error',
  'no-session',
  'rotation',
  'sign-in',
  'oauth',
  'connect',
  'load',
  'refresh',
  'disconnect',
  'preview',
  'render',
  'empty',
  'overflow',
  'accessibility',
  'navigation',
  'insufficient',
  'unverified'
]);
export function decodeInbox(output, exit, build, offline = false) {
  if (typeof output !== 'string' || !/^\d{1,10}$/.test(build)) return { state: 'unknown' };
  const parts = output.match(/^inbox-v2 (\d+) ([a-z-]+) (-|[A-Za-z0-9+/]{43}=)\n$/);
  if (!parts || parts[1] !== build) return { state: 'unknown' };
  const [, , state, tag] = parts;
  if (offline) return { state: exit === 0 && state === 'offline' && tag === '-' ? 'offline' : 'unknown' };
  if (exit === 0 && state === 'rendered' && tag !== '-') return { state, tag };
  return { state: exit === 1 && states.has(state) && tag === '-' ? state : 'unknown' };
}
export async function checkInboxBuild(item, temp, signal, challenge) {
  const { binary, appPath, proof } = item;
  const current = await identify(dirname(appPath), basename(appPath), signal);
  if (
    current.sha256 !== proof.sha256 ||
    current.build !== proof.build ||
    current.cdhash !== proof.cdhash ||
    current.identifier !== proof.identifier
  )
    throw changed();
  const options = {
    cwd: temp,
    signal,
    timeout: 120000,
    killSignal: /** @type {const} */ ('SIGKILL'),
    maxBuffer: 1024,
    env: { HOME: homedir(), TMPDIR: temp, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' }
  };
  let output,
    exit = 0;
  try {
    output = (await exec(binary, ['--peyton-inbox-check', challenge], options)).stdout;
  } catch (e) {
    output = e.stdout;
    exit = e.code;
  }
  return decodeInbox(output, exit, proof.build, challenge === 'offline');
}

// Consume before opening either live app. A crash or uncertain exit must never
// result in an automatic replay. Only a fixed state enum leaves the runner.
export async function compareSessions(items, run, save) {
  const states = ['pending', 'pending'];
  const challenge = randomBytes(32).toString('hex');
  save([...states]);
  let first;
  for (const [index, item] of items.entries()) {
    const result = await run(item, challenge);
    let state = result.state;
    if (state === 'rendered') {
      if (!result.tag) state = 'unknown';
      else if (index === 0) first = result.tag;
      else if (first && result.tag !== first) state = 'different-account';
    }
    states[index] = state;
    if (!index && ['unknown', 'unsafe', 'rotation', 'sign-in'].includes(state)) states[1] = 'skipped';
    save([...states]);
    if (states[1] === 'skipped') break;
  }
  return states.every(s => s === 'rendered');
}

export function inboxCandidate(app, mission, project, tickets) {
  if (!mission.inboxPolicy || mission.buildInbox) return;
  const settings = app.store.all('local_settings'),
    policy = inboxPolicy(project, settings);
  return tickets.find(
    t =>
      t.projectId === project.id &&
      allowsInbox(policy, mission, project, t.id) &&
      !mission.inboxChecks.some(c => c.ticketId === t.id) &&
      eligible(app, project, t)
  );
}
export function runAuthenticatedPair(app, project, ticket, body) {
  return compareApproved(app, project, ticket, body, null);
}
export function runMissionPair(app, project, ticket, mission, signal) {
  return compareApproved(app, project, ticket, null, { mission, signal });
}
async function compareApproved(app, project, ticket, body, automatic) {
  const { store } = app,
    spec = eligible(app, project, ticket);
  if (!spec) throw changed();
  const request = inboxPermission(ticket, spec);
  const authorize = () => pairScope(project, ticket, request, store.all('local_settings')).approval;
  const approval = authorize();
  if (automatic) assertInboxMission(app, project, ticket, automatic.mission);
  else if (body.approve !== true || body.approval !== approval) throw changed();
  const grant = automatic ? { id: id(), approvedAt: now() } : grantPermission(project, { ...request, approve: true });
  const view = ticketView(project, ticket),
    signal = automatic ? AbortSignal.any([automatic.signal, AbortSignal.timeout(900000)]) : AbortSignal.timeout(900000);
  const stamp = digest([project, ticket]);
  const current = () => {
    signal.throwIfAborted();
    if (automatic) assertInboxMission(app, project, ticket, automatic.mission);
    if (
      app.closing ||
      app.queue.preferences().paused ||
      digest([store.get('projects', project.id), store.get('tickets', ticket.id)]) !== stamp ||
      digest(nativeContract(app, project, ticket) ?? null) !== digest(spec)
    )
      throw changed();
  };
  const check = async () => {
    current();
    const history = store.where('runs', 'ticketId', ticket.id);
    const verified = await passingChecks(view, ticket, history);
    if (
      verified?.runId !== spec.runId ||
      verified.source !== spec.source ||
      verified.targets !== spec.targets ||
      verified.nativeBuild !== spec.build ||
      !sameCheck(
        history.find(r => r.id === spec.runId),
        view,
        ticket
      ) ||
      (await compose(view, [])) !== spec.tree
    )
      throw changed();
    current();
  };
  if (automatic) {
    await check();
    const { receipt } = pairScope(project, ticket, request, store.all('local_settings'));
    const status = priorInboxResult(receipt, automatic.mission.inboxPolicy);
    if (status)
      return {
        passed: status === 'reused',
        contentChecked: status === 'reused',
        status,
        builds: receipt.builds.map(b => b.build),
        at: receipt.at
      };
  }
  try {
    return await withNativePair(
      app,
      project,
      ticket,
      spec,
      signal,
      check,
      instrumentInbox,
      async (temp, a, b, builds) => {
        for (const item of [a, b])
          if ((await checkInboxBuild(item, temp, signal, 'offline')).state !== 'offline') throw changed();
        await check();
        if (approval !== authorize()) throw changed();
        const save = states => {
          current();
          store.put('local_settings', {
            id: key(grant.id),
            ticketId: ticket.id,
            projectId: project.id,
            scope: digest(request),
            approvedAt: grant.approvedAt,
            ...(automatic ? { policy: automatic.mission.inboxPolicy, missionId: automatic.mission.runId } : {}),
            at: now(),
            builds: builds.map((build, i) => ({ ...build, state: states[i] })),
            passed: states.every(s => s === 'rendered')
          });
        };
        const passed = await compareSessions(
          [a, b],
          async (item, challenge) => {
            await check();
            return checkInboxBuild(item, temp, signal, challenge);
          },
          save
        );
        return automatic
          ? {
              passed,
              contentChecked: passed,
              status: passed ? 'passed' : 'held',
              builds: builds.map(b => b.build),
              at: now()
            }
          : { passed };
      }
    );
  } catch {
    throw fail('Peyton could not verify the signed test pair. Review the saved check before trying again.', 409);
  }
}

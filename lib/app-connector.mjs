import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, lstat, realpath, mkdir, open } from 'node:fs/promises';
import { join, resolve, basename, dirname } from 'node:path';
import { constants } from 'node:fs';
import { activePermissions } from './project-permissions.mjs';
import { activeSigning, systemTool } from './code-signing.mjs';
import { passingChecks, testProfile } from './verification.mjs';
import { bundleIdentity } from './live-confirmation.mjs';
import { ticketView } from './ticket-folder.mjs';
import { withoutCredentials } from './child-env.mjs';
import { fail } from './store.mjs';

export const appConnectorProtocol = 'peyton-app-check-v1';
export const attachmentOperation = 'mail.attachment-save';
export const appConnectorCheck = 'App connector saves a demo attachment without mailbox changes';
export const appConnectorSaveAsCheck = 'App connector saves through the app Save As action';
export const attachmentMaxBytes = 25_000_000;

// The working directory belongs to the retained bundle. The authenticated
// launcher supplies the ticket root separately, including for one-shot use.
export const connectorEnvironment = root => ({ PEYTON_TEST_ROOT: root });
export const executeFrame = (root, directory, id) =>
  Object.freeze({
    type: 'execute',
    protocol: appConnectorProtocol,
    id,
    operation: attachmentOperation,
    selector: 'read-peyton-test',
    root,
    directory,
    name: `attachment-${id}.bin`,
    maxBytes: attachmentMaxBytes
  });
export const wireFrame = (frame, scoped, accountBinding) => (scoped ? { ...frame, accountBinding } : frame);
export const connectorPermission = {
  capability: 'authenticated-testing',
  resource: 'Peyton Mail · one already-read [Peyton test] Inbox message',
  actions: [
    'Inspect one matching test message’s attachment metadata',
    'Save one attachment inside this ticket’s build/peyton-checks folder'
  ],
  limits:
    'One attachment, at most 25 MB. Only an already-read Inbox message whose subject starts with [Peyton test]. Preserve read flags, labels and stars. No sending, deletion, mailbox changes or unrelated message reads. Use the current validated build of this project’s approved signed app; a rebuild alone does not require another approval before the check runs. Credentials and private contents stay inside the app. No private contents or filenames in prompts or reports. One operation per approval; never silently repeat an uncertain download.'
};

export function connectorPolicy(project, ticketId) {
  const signing = activeSigning(project);
  if (!signing || signing.bundle !== 'build/Peyton Mail.app')
    throw fail('Approve signing for this project’s Peyton Mail app first.', 409);
  return {
    version: 1,
    operation: attachmentOperation,
    ticketId,
    bundle: signing.bundle,
    bundleId: 'local.peyton.mail',
    identitySha1: signing.identitySha1,
    buildPolicy: 'current-validated',
    selector: 'read-peyton-test',
    destination: 'build/peyton-checks',
    maxBytes: attachmentMaxBytes,
    maxOperations: 1
  };
}

// Recognize the complete older contract, not loose keywords in an owner grant.
// A newer target still needs an explicit owner decision: this only prepares it.
export function legacyAttachmentSource(project, ticket, includeRevoked = false) {
  return (
    (project.permissions ?? []).findLast(grant => {
      if (
        grant.projectId !== project.id ||
        grant.projectPath !== project.path ||
        grant.sourceTicketId !== ticket.id ||
        grant.approvedBy !== 'owner' ||
        (!includeRevoked && grant.status !== 'approved') ||
        !['approved', 'revoked'].includes(grant.status) ||
        grant.appConnector ||
        grant.capability !== 'authenticated-testing' ||
        grant.resource !== 'Peyton Mail · one owner-selected [Peyton test] Gmail message' ||
        !Array.isArray(grant.actions) ||
        grant.actions.length !== 2
      )
        return false;
      const owner = grant.actions[0].match(
        /^Read attachment metadata for the one already-read message ([^\n]{1,80}) selects\.$/
      )?.[1];
      const target = grant.limits.match(
        /^Use Peyton Mail (\d+\.\d+\.\d+), build (\d{1,12}), from this ticket’s project folder\. /
      );
      if (
        !owner ||
        !target ||
        grant.actions[1] !==
          `Use Save As in Peyton Mail to save one attachment within the 25 MB limit to a location ${owner} chooses inside this ticket’s project folder.`
      )
        return false;
      return (
        grant.limits ===
        `Use Peyton Mail ${target[1]}, build ${target[2]}, from this ticket’s project folder. ${owner} performs Google sign-in in the app. Preserve read flags, labels and stars. Exclude sending, deletion, mail modification and unrelated messages. Keep credentials and message and attachment contents out of prompts, logs and reports. Retain only whether the file appeared and the app build. If the signed-in test adapter is unavailable, Peyton should record ${owner}’s observation from build ${target[2]}.`
      );
    }) ?? null
  );
}
export function saveAsPermission(source) {
  const owner = source.actions[0].match(/message ([^\n]{1,80}) selects\.$/)[1];
  return {
    capability: source.capability,
    resource: source.resource,
    actions: [...source.actions],
    limits: `Use this project’s current validated signed Peyton Mail build retained by Peyton for this ticket. ${owner} performs Google sign-in in the app. Preserve read flags, labels and stars. Exclude sending, deletion, mail modification and unrelated messages. Keep credentials and message and attachment contents out of prompts, logs and reports. Retain only whether the file appeared and the app build. If the signed-in test adapter is unavailable, record the exact tested build and limitation. The owner selects the newest already-read Inbox message whose subject starts with [Peyton test] and the ticket project folder as the Save As destination. One attachment within 25 MB. One operation across this grant and its source grant; never silently repeat an uncertain download.`
  };
}
export function saveAsConnectorPolicy(project, ticketId, sourceGrantId) {
  return { ...connectorPolicy(project, ticketId), version: 2, destination: '.', flow: 'save-as', sourceGrantId };
}
export function attachmentRetryPermission(source, reason = 'missing-test-message') {
  const permission = saveAsPermission(source);
  return {
    ...permission,
    limits:
      permission.limits +
      (reason === 'app-failure'
        ? ' The owner explicitly requested one additional attempt after a confirmed failed app check with no saved output. All earlier attempts and their consumed allowances remain recorded.'
        : ' The owner explicitly requested one additional attempt after a confirmed missing-test-message failure. The original attempt and its consumed allowance remain recorded.')
  };
}
export function validConnectorPolicy(value) {
  return Boolean(
    value &&
    Object.keys(value).sort().join() ===
      [
        'version',
        'operation',
        'ticketId',
        'bundle',
        'bundleId',
        'identitySha1',
        'buildPolicy',
        'selector',
        'destination',
        'maxBytes',
        'maxOperations',
        ...(value.version === 2 ? ['flow', 'sourceGrantId'] : [])
      ]
        .sort()
        .join() &&
    [1, 2].includes(value.version) &&
    value.operation === attachmentOperation &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.ticketId) &&
    value.bundle === 'build/Peyton Mail.app' &&
    value.bundleId === 'local.peyton.mail' &&
    /^[a-f0-9]{40}$/i.test(value.identitySha1) &&
    value.buildPolicy === 'current-validated' &&
    value.selector === 'read-peyton-test' &&
    (value.version === 1
      ? value.destination === 'build/peyton-checks'
      : value.destination === '.' &&
        value.flow === 'save-as' &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.sourceGrantId)) &&
    value.maxBytes === attachmentMaxBytes &&
    value.maxOperations === 1
  );
}
export function connectorGrant(project, ticket) {
  if (activeSigning(project)?.bundle !== 'build/Peyton Mail.app') return null;
  // Adapter metadata describes how to execute a grant; it is not another owner
  // permission. Reuse an identical saved scope for its original ticket. Never
  // infer authority from a subset of words in free-form actions or limits.
  return (
    activePermissions(project)
      .map(grant =>
        !Object.hasOwn(grant, 'appConnector') && grant.sourceTicketId === ticket.id
          ? { ...grant, appConnector: connectorPolicy(project, ticket.id) }
          : grant
      )
      .findLast(grant => {
        const source =
          grant.appConnector?.version === 2
            ? legacyAttachmentSource(
                {
                  ...project,
                  permissions: (project.permissions ?? []).filter(g => g.id === grant.appConnector.sourceGrantId)
                },
                ticket,
                true
              )
            : null;
        if (grant.appConnector?.version === 2 && (!source || grant.sourcePermissionId !== source.id)) return false;
        const previous = grant.retryOf && (project.permissions ?? []).find(g => g.id === grant.retryOf);
        const after =
          grant.retryAfterGrantId && (project.permissions ?? []).find(g => g.id === grant.retryAfterGrantId);
        if (grant.retryReason !== undefined && grant.retryReason !== 'app-failure') return false;
        if (
          grant.retryAfterGrantId &&
          (!source ||
            grant.retryReason !== 'app-failure' ||
            !after ||
            after.status !== 'revoked' ||
            after.approvedBy !== 'owner' ||
            after.retryOf !== grant.retryOf ||
            after.retryAfterGrantId ||
            after.sourceTicketId !== ticket.id ||
            after.sourcePermissionId !== source?.id ||
            JSON.stringify(after.appConnector) !== JSON.stringify(grant.appConnector) ||
            after.limits !== attachmentRetryPermission(source).limits ||
            after.retryRunId === grant.retryRunId)
        )
          return false;
        if (
          grant.retryOf &&
          (!source ||
            !previous ||
            previous.retryOf ||
            previous.status !== 'revoked' ||
            previous.approvedBy !== 'owner' ||
            previous.sourceTicketId !== ticket.id ||
            previous.sourcePermissionId !== source.id ||
            JSON.stringify(previous.appConnector) !== JSON.stringify(grant.appConnector) ||
            previous.limits !== saveAsPermission(source).limits ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(grant.retryRunId ?? ''))
        )
          return false;
        const permission = source
          ? grant.retryOf
            ? attachmentRetryPermission(source, grant.retryReason)
            : saveAsPermission(source)
          : connectorPermission;
        return (
          grant.approvedBy === 'owner' &&
          grant.capability === permission.capability &&
          grant.resource === permission.resource &&
          JSON.stringify(grant.actions) === JSON.stringify(permission.actions) &&
          grant.limits === permission.limits &&
          validConnectorPolicy(grant.appConnector) &&
          grant.appConnector.ticketId === ticket.id &&
          grant.appConnector.identitySha1 === activeSigning(project)?.identitySha1
        );
      }) ?? null
  );
}

// The grant can change target without renewing its single operation.
export const connectorUsageKey = grant =>
  'app-check:' + (grant.retryOf ? grant.id : (grant.appConnector?.sourceGrantId ?? grant.id));

export function connectorAccess(project, ticket) {
  const grant = connectorGrant(project, ticket);
  if (grant) return { state: 'approved', grantId: grant.id };
  // A legacy approval is evidence that access was granted, not authority to
  // substitute automatic message selection, a different build or file flow.
  const legacy = activePermissions(project).findLast(
    grant =>
      grant.approvedBy === 'owner' &&
      grant.sourceTicketId === ticket.id &&
      grant.capability === 'authenticated-testing' &&
      grant.resource === 'Peyton Mail · one owner-selected [Peyton test] Gmail message'
  );
  return legacy
    ? {
        state: 'adapter-blocked',
        grantId: legacy.id,
        detail:
          'Attachment access is already approved. Peyton’s connector cannot yet follow the saved owner-selected message, Save As and build limits. Peyton owns this technical blocker; another approval is not requested.'
      }
    : null;
}

export function connectorBlocksWork(project, ticket) {
  return Boolean(
    ticket.appConnector
      ? ticket.appConnector.status !== 'passed'
      : ticket.executionBlocker?.owner === 'peyton' && connectorAccess(project, ticket)
  );
}

// Select Peyton's own immutable signed snapshot, never a worker-supplied path or
// the mutable latest-signed alias. All original checks must still match files.
export async function connectorSnapshot({ dataDir, project, ticket, runs, flow = 'background' }) {
  const view = ticketView(project, ticket),
    passing = await passingChecks(
      view,
      ticket,
      runs.filter(run => !run.appConnector || run.status === 'succeeded')
    );
  if (!passing) throw fail('Run current automated checks before connecting the app.', 409);
  const latest = runs.find(run => run.id === passing.runId);
  const baseline = latest?.appConnector?.baselineRunId
    ? runs.find(run => run.id === latest.appConnector.baselineRunId)
    : latest;
  if (!baseline || baseline.ticketId !== ticket.id || baseline.revision !== ticket.revision || !baseline.report?.passed)
    throw fail('The app check baseline is unavailable.', 409);
  if (
    JSON.stringify(testProfile(baseline.context?.project?.testProfile)) !==
    JSON.stringify(testProfile(project.testProfile))
  )
    throw fail('The verification profile changed. Recheck the app before connecting.', 409);
  const signed = baseline.report.checks.find(check => check.kind === 'code-signing' && check.passed);
  const native = baseline.report.checks.find(check => check.kind === 'native-smoke' && check.passed);
  const bundle = join(resolve(dataDir), 'signed', project.id, baseline.id, 'Peyton Mail.app');
  if (
    !signed ||
    signed.signedPath !== bundle ||
    !native ||
    !activeSigning(project) ||
    signed.identitySha1 !== project.signing.identitySha1
  )
    throw fail('Recheck the app to retain an immutable approved signed build.', 409);
  const identity = bundleIdentity({ path: dirname(bundle) }, basename(bundle));
  await requireConnectorFixtures(bundle, baseline.report.checks, flow);
  return {
    bundle,
    executable: join(bundle, 'Contents/MacOS/PeytonMail'),
    identity,
    baseline,
    source: passing.source,
    targets: passing.targets,
    root: await realpath(view.path)
  };
}
export async function requireConnectorFixtures(bundle, checks, flow) {
  const plist = await readFile(join(bundle, 'Contents/Info.plist'), 'utf8');
  if (
    ![1, 2].some(version => plist.includes(`<key>PeytonAppConnectorVersion</key><string>${version}</string>`)) ||
    !plist.includes('<key>CFBundleIdentifier</key><string>local.peyton.mail</string>')
  )
    throw fail('This build does not contain the scoped app connector.', 409);
  // The actual linked app must exercise the adapter in its isolated native check.
  if (!checks.some(check => check.kind === 'native-smoke' && check.passed && check.connectorFixturePassed === true))
    throw fail('This build has no passing native connector fixture.', 409);
  if (
    flow === 'save-as' &&
    (!plist.includes('<key>PeytonAppConnectorVersion</key><string>2</string>') ||
      !checks.some(
        check => check.kind === 'native-smoke' && check.passed && check.connectorSaveAsFixturePassed === true
      ))
  )
    throw fail('Recheck a build with the linked Save As connector before updating its target.', 409);
}
export async function verifyConnectorSnapshot(snapshot, identitySha1, exec = systemTool) {
  if (bundleIdentity({ path: dirname(snapshot.bundle) }, basename(snapshot.bundle)).sha256 !== snapshot.identity.sha256)
    throw fail('The signed app changed; recheck it before connecting.', 409);
  const verified = await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', snapshot.bundle]);
  if (verified.code !== 0) throw fail('The app signature no longer verifies.', 409);
  // Signature identity is independently checked by the signed-copy gate and the
  // designated requirement below; no credential or keychain item is read here.
  const requirement = await exec('/usr/bin/codesign', [
    '--verify',
    '-R',
    `=certificate leaf = H"${identitySha1}" and identifier "local.peyton.mail"`,
    snapshot.bundle
  ]);
  if (requirement.code !== 0) throw fail('This app does not match the project’s approved signing identity.', 409);
}

async function outputDirectory(root, destination = 'build/peyton-checks') {
  let directory = root;
  for (const name of destination === '.' ? [] : ['build', 'peyton-checks']) {
    directory = join(directory, name);
    await mkdir(directory, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(directory)) !== directory)
      throw fail('The app check output folder must stay inside the project, without links.', 409);
  }
  return directory;
}
export async function verifySavedAttachment(path, receipt, maxBytes = attachmentMaxBytes) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes || info.size !== receipt.bytes)
      throw fail('The saved attachment does not match its receipt.', 409);
    const sha256 = createHash('sha256'),
      buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      sha256.update(buffer.subarray(0, bytesRead));
    }
    if (sha256.digest('hex') !== receipt.sha256)
      throw fail('The saved attachment hash differs from the app receipt.', 409);
  } finally {
    await file.close();
  }
  return true;
}

const states = ['ready', 'needs-sign-in', 'busy', 'unavailable'];
const resultCodes = [
  'passed',
  'no-test-message',
  'no-attachment',
  'not-read',
  'too-large',
  'needs-sign-in',
  'failed',
  'cancelled'
];
export function connectorFrame(frame, scoped = false) {
  if (scoped && frame?.type === 'hello') {
    const { accountBinding, ...rest } = frame;
    if (typeof accountBinding !== 'string' || !/^[a-f0-9]{64}$/.test(accountBinding))
      throw fail('Missing account binding.', 409);
    connectorFrame(rest);
    return frame;
  }
  const keys = frame && typeof frame === 'object' && !Array.isArray(frame) ? Object.keys(frame).sort().join() : '';
  const hasSaveAs = frame != null && Object.hasOwn(frame, 'saveAsUsed');
  if (
    keys === ['type', 'protocol', 'bundleId', 'version', 'build', 'mode'].sort().join() &&
    frame.type === 'hello' &&
    frame.protocol === appConnectorProtocol &&
    frame.bundleId === 'local.peyton.mail' &&
    ['live', 'fixture'].includes(frame.mode) &&
    /^\d+\.\d+\.\d+$/.test(frame.version) &&
    /^\d{1,12}$/.test(frame.build)
  )
    return frame;
  if (keys === 'state,type' && frame.type === 'state' && states.includes(frame.state)) return frame;
  if (
    keys ===
      [
        'type',
        'id',
        'code',
        'bytes',
        'sha256',
        'readPreserved',
        'labelsPreserved',
        'starsPreserved',
        ...(hasSaveAs ? ['saveAsUsed'] : [])
      ]
        .sort()
        .join() &&
    (!hasSaveAs || typeof frame.saveAsUsed === 'boolean') &&
    frame.type === 'result' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(frame.id) &&
    resultCodes.includes(frame.code) &&
    Number.isSafeInteger(frame.bytes) &&
    frame.bytes >= 0 &&
    frame.bytes <= attachmentMaxBytes &&
    (frame.sha256 === '' || /^[a-f0-9]{64}$/.test(frame.sha256)) &&
    ['readPreserved', 'labelsPreserved', 'starsPreserved'].every(key => typeof frame[key] === 'boolean')
  )
    return frame;
  throw fail('The app connector returned an invalid response. Private output was discarded.', 502);
}

/** Private inherited pipes, never a browser-visible listener or worker tool. */
export function createAppConnectorManager({
  authorize,
  changed = () => {},
  launched = (_authority, _key) => {},
  spawnImpl = spawn,
  verify = verifyConnectorSnapshot,
  connectTimeoutMs = 30_000,
  operationTimeoutMs = 120_000
}) {
  const sessions = new Map();
  const attempts = new Map();
  let closed = false,
    generation = 0;
  function dispose(session) {
    if (session.closed) return;
    session.closed = true;
    session.state = 'unavailable';
    clearTimeout(session.timer);
    session.input?.destroy();
    session.output?.destroy();
    if (session.child?.pid) {
      try {
        process.kill(-session.child.pid, 'SIGTERM');
      } catch {
        /* Already exited. */
      }
    }
    session.reject?.(fail('The app connection closed. The operation was not repeated.', 502));
    changed();
  }
  async function prepare(ticketId) {
    if (closed) throw fail('Peyton is shutting down.', 409);
    const epoch = generation;
    let authority;
    try {
      authority = await authorize(ticketId);
    } catch (error) {
      const earlier = sessions.get(ticketId);
      if (earlier) dispose(earlier);
      throw error;
    }
    const key = `${authority.grant.id}:${authority.snapshot.identity.sha256}`;
    const earlier = sessions.get(ticketId);
    if (earlier?.key === key && earlier.closed && (attempts.get(key) ?? 0) >= 2 && !earlier.sent)
      throw fail('The app connection stopped after its allowed attempts. No operation was repeated.', 409);
    if (
      earlier?.key === key &&
      (!earlier.closed || earlier.sent || (attempts.get(key) ?? 0) >= 2 || Date.now() < earlier.retryAt)
    )
      return earlier;
    if (earlier) dispose(earlier);
    await verify(authority.snapshot, authority.grant.appConnector.identitySha1);
    await launched(authority, key);
    if (closed || epoch !== generation) throw fail('The app authority changed while connecting.', 409);
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    const session = {
      ticketId,
      key,
      authority,
      state: 'connecting',
      hello: null,
      child: null,
      input: null,
      output: null,
      timer: null,
      resolve: null,
      reject: null,
      operation: null,
      sent: false,
      buffer: '',
      closed: false,
      retryAt: Date.now() + 5000
    };
    sessions.set(ticketId, session);
    const child = spawnImpl(
      authority.snapshot.executable,
      authority.scoped ? ['--peyton-connector', '--scoped-testing'] : ['--peyton-connector'],
      {
        cwd: authority.snapshot.bundle,
        detached: true,
        // Independent of the request body and the retained build location.
        // The app must authenticate the caller before trusting launch inputs.
        env: { ...withoutCredentials(), ...connectorEnvironment(authority.snapshot.root) },
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']
      }
    );
    session.child = child;
    session.input = child.stdio[3];
    session.output = child.stdio[4];
    session.input.on('error', () => dispose(session));
    session.output.on('error', () => dispose(session));
    session.timer = setTimeout(() => {
      session.state = 'unavailable';
      dispose(session);
    }, connectTimeoutMs);
    child.once('error', () => {
      session.state = 'unavailable';
      dispose(session);
    });
    child.once('exit', code => {
      if (code === 0) attempts.set(key, 2);
      if (sessions.get(ticketId) === session) dispose(session);
    });
    session.output.setEncoding('utf8');
    session.output.on('data', chunk => {
      try {
        session.buffer += chunk;
        if (Buffer.byteLength(session.buffer) > 8192) throw Error('Oversized frame');
        let line;
        while ((line = session.buffer.indexOf('\n')) >= 0) {
          const frame = connectorFrame(JSON.parse(session.buffer.slice(0, line)), authority.scoped === true);
          session.buffer = session.buffer.slice(line + 1);
          if (frame.type === 'hello') {
            if (
              session.hello ||
              frame.version !== authority.snapshot.identity.version ||
              frame.build !== authority.snapshot.identity.build ||
              frame.mode !== (authority.mode ?? 'live')
            )
              throw Error('Unexpected app identity or fixture');
            session.hello = frame;
          } else if (frame.type === 'state') {
            if (!session.hello) throw Error('Missing app identity');
            const previous = session.state;
            session.state = frame.state;
            clearTimeout(session.timer);
            if (frame.state === 'unavailable') dispose(session);
            else if (previous !== session.state) changed();
          } else {
            if (!session.operation || frame.id !== session.operation.id || !session.sent)
              throw Error('Unexpected receipt');
            session.resolve?.(frame);
            session.resolve = null;
            session.reject = null;
          }
        }
      } catch {
        session.state = 'unavailable';
        dispose(session);
      }
    });
    return session;
  }
  async function execute(ticketId, id, { signal, onSent = (_frame, _account) => {} }) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw fail('Invalid app operation ID.');
    if (signal.aborted) throw fail('The app check was cancelled.', 409);
    const session = await prepare(ticketId);
    if (session.state !== 'ready' || session.sent) throw fail('The app is not ready for a new check.', 409);
    const latest = await authorize(ticketId);
    if (`${latest.grant.id}:${latest.snapshot.identity.sha256}` !== session.key)
      throw fail('The approved app changed before execution.', 409);
    await verify(latest.snapshot, latest.grant.appConnector.identitySha1);
    const saveAs = latest.grant.appConnector?.flow === 'save-as';
    const directory = await outputDirectory(latest.snapshot.root, latest.grant.appConnector.destination),
      name = `attachment-${id}.bin`,
      path = join(directory, name);
    try {
      await lstat(path);
      throw fail('An output already exists. The app check will not overwrite or repeat it.', 409);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const response = new Promise((resolve, reject) => {
      session.resolve = resolve;
      session.reject = reject;
    });
    // A durable consumption write can fail before the await below. Cleanup
    // still rejects this receipt promise; keep that early rejection handled.
    response.catch(() => {});
    session.operation = { id, path };
    session.sent = true;
    const cancel = () => dispose(session);
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, operationTimeoutMs);
    try {
      if (signal.aborted) cancel();
      else {
        const frame = executeFrame(latest.snapshot.root, directory, id);
        if (session.closed || session.state !== 'ready' || signal.aborted || session.authority.scoped !== latest.scoped)
          throw fail('The app is no longer ready.', 409);
        const account = session.hello?.accountBinding;
        onSent(frame, account);
        session.input.write(JSON.stringify(wireFrame(frame, latest.scoped, account)) + '\n');
      }
      const result = await response;
      if (signal.aborted) throw fail('The app check was cancelled.', 409);
      if (result.code !== 'passed') return { ...result, passed: false };
      if (saveAs && result.saveAsUsed !== true)
        throw fail('The app did not complete its Save As flow. No pass was recorded.', 502);
      if (!result.readPreserved || !result.labelsPreserved || !result.starsPreserved || !result.sha256)
        throw fail('The app did not establish mailbox preservation.', 502);
      await verifySavedAttachment(path, result);
      return {
        ...result,
        passed: true,
        relativeFile: saveAs ? name : `build/peyton-checks/${name}`,
        baselineRunId: latest.snapshot.baseline.id
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      dispose(session);
    }
  }
  return {
    prepare,
    execute,
    status: ticketId => sessions.get(ticketId)?.state ?? 'disconnected',
    revoke: (projectId, grantId) => {
      generation++;
      for (const session of sessions.values())
        if (session.authority.grant.projectId === projectId && (!grantId || session.authority.grant.id === grantId))
          dispose(session);
    },
    reset: () => {
      generation++;
      for (const session of [...sessions.values()]) dispose(session);
      sessions.clear();
    },
    close: () => {
      closed = true;
      for (const session of [...sessions.values()]) dispose(session);
    }
  };
}

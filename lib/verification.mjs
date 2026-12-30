import { checkModuleExamples, moduleRunner } from './module-examples.mjs';
import { customerProfile, isCustomerProfile, outcomeCheck } from './customer-outcome.mjs';
import { resilientBrowser } from './browser-recovery.mjs';
import { guestSandbox } from './guest.mjs';
import { goalCheck } from './goal-healing.mjs';
import { goalBrowserProfile, appendFeedbackSteps } from './goal-browser.mjs';
import { scanFolder, treeFingerprint } from './ticket-workspace.mjs';
import { inspectSmokeOutput } from './step-evidence.mjs';
import { acceptanceRules } from './completion.mjs';
import { desktopCheck, desktopPlan } from './desktop-checks.mjs';
import { screenshotPNG } from './ticket-images.mjs';
import { freshCandidate } from './native-candidate.mjs';
import { desktopObstacle, nativeRequest, evidenceGap } from './native-recovery.mjs';
import { browserProfile, runBrowserChecks } from './browser-verification.mjs';
import { spawn, execFile } from 'node:child_process';
import { mkdir, readFile, writeFile, realpath, stat, rm } from 'node:fs/promises';
import { resolve, relative, join, isAbsolute, basename, extname, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { fail, text } from './store.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { withoutCredentials } from './child-env.mjs';
import { activeSigning, signAfterChecks } from './code-signing.mjs';
import { collectSource } from './source-repository.mjs';
import { prepareBuild } from './build-sequence.mjs';
import { goalTestSignal, testRunSignal } from './test-integrity.mjs';
import { checkFailure } from './check-failure.mjs';
import { regressionProof } from './regression-proof.mjs';
export const verificationRunnerVersion = 'app-owned-native-v2';
const hash = value => createHash('sha256').update(value).digest('hex');
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const sensitive = p => isSensitivePath(p, { extra: /^node_modules$/i });
function relativePath(value) {
  const p = text(value, 'Test path', 2000, true);
  if (isAbsolute(p) || p.split(/[\\/]/).includes('..') || sensitive(p))
    throw fail('Use a project-relative, non-sensitive test path.');
  return p;
}
export function testProfile(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!plain(value) || value.version !== 1) throw fail('Use a version 1 test profile.');
  if (
    (value.enabled !== undefined && typeof value.enabled !== 'boolean') ||
    (value.autoVerify !== undefined && typeof value.autoVerify !== 'boolean') ||
    (value.completePhaseOnPass !== undefined && typeof value.completePhaseOnPass !== 'boolean') ||
    (value.checkAfterBuild !== undefined && typeof value.checkAfterBuild !== 'boolean')
  )
    throw fail('Test profile switches must be booleans.');
  if (
    value.ticketIds !== undefined &&
    (!Array.isArray(value.ticketIds) ||
      value.ticketIds.length > 50 ||
      value.ticketIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) ||
      new Set(value.ticketIds).size !== value.ticketIds.length)
  )
    throw fail('Test-plan ticket scope must contain up to 50 distinct ticket IDs.');
  const commands = value.commands ?? [];
  if (!Array.isArray(commands) || commands.length > 8) throw fail('Use up to 8 test commands.');
  const normalized = commands.map(c => {
    if (
      !plain(c) ||
      !Array.isArray(c.argv) ||
      !c.argv.length ||
      c.argv.length > 30 ||
      !c.argv.every(a => typeof a === 'string' && a.length <= 2000) ||
      !['build', 'test'].includes(c.kind)
    )
      throw fail('Each check needs build/test kind and a command argument array.');
    const timeoutSeconds = c.timeoutSeconds ?? 60;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300)
      throw fail('Test command timeouts must be 1–300 seconds.');
    return { name: text(c.name, 'Check name', 100, true), kind: c.kind, argv: c.argv, timeoutSeconds };
  });
  const regression =
    value.regression === undefined || value.regression === null
      ? null
      : (() => {
          const c = value.regression;
          if (
            !plain(c) ||
            !Array.isArray(c.argv) ||
            !c.argv.length ||
            c.argv.length > 30 ||
            !c.argv.every(a => typeof a === 'string' && a.length <= 2000)
          )
            throw fail('Regression proof needs a command argument array.');
          const timeoutSeconds = c.timeoutSeconds ?? 60;
          if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300)
            throw fail('Regression proof timeout must be 1–300 seconds.');
          return { argv: c.argv, timeoutSeconds };
        })();
  const sources = value.sources ?? [],
    targets = value.targets ?? [];
  if (!Array.isArray(sources) || sources.length > 50 || !Array.isArray(targets) || targets.length > 10)
    throw fail('Use up to 50 source files and 10 build targets.');
  let browser = null,
    native = null;
  if (value.browser) browser = browserProfile(value.browser, relativePath);
  if (value.native) {
    if (!plain(value.native)) throw fail('Invalid native smoke profile.');
    const desktop = desktopPlan(value.native.desktop);
    native = { executable: relativePath(value.native.executable), ...(desktop ? { desktop } : {}) };
  }
  if (browser && !sources.length && !targets.length)
    throw fail('Browser verification needs source files or build targets for exact-revision evidence.');
  if (!commands.length && !browser && !native) throw fail('Configure at least one check.');
  return {
    version: 1,
    ...(value.ticketIds?.length ? { ticketIds: [...value.ticketIds] } : {}),
    enabled: value.enabled !== false,
    autoVerify: value.autoVerify === true,
    completePhaseOnPass: value.completePhaseOnPass === true,
    checkAfterBuild: value.checkAfterBuild !== false,
    commands: normalized,
    ...acceptanceRules(value.acceptanceChecks, normalized),
    ...(regression ? { regression } : {}),
    sources: sources.map(relativePath),
    targets: targets.map(relativePath),
    browser,
    native
  };
}
// Goal checks are selected by the host. A product cannot supply an executable,
// alternate discovery arguments, extra build steps, or a test-runner config.
export function goalTestProfile(runtime = 'node') {
  if (!['node', 'python'].includes(runtime)) throw fail('Unsupported goal runtime.');
  const argv =
    runtime === 'python'
      ? ['/usr/bin/python3', '-I', '-B', '-S', '-m', 'unittest', 'discover', '-s', '.', '-p', 'test*.py']
      : [process.execPath, '--test'];
  return testProfile({
    version: 1,
    commands: [{ name: 'Product regression tests', kind: 'test', argv, timeoutSeconds: 180 }]
  });
}
const verificationName = name =>
  /^(?:(?:automated |local )?(?:verify|verification|tests?|testing|qa))$/i.test(name?.trim() ?? '');
// After a worker edits the project in a non-verification phase, Peyton reruns the saved checks
// itself before that phase can complete. Projects without an enabled profile keep worker-reported completion.
export function checksAfterBuild(project, phase, ticket) {
  const profile = project?.testProfile;
  return Boolean(
    project?.path &&
    profile?.enabled &&
    profile.checkAfterBuild !== false &&
    (!profile.ticketIds?.length || profile.ticketIds.includes(ticket?.id)) &&
    phase &&
    !verificationName(phase.name) &&
    phase.assignment?.provider !== 'manual'
  );
}
// A short, bounded description of what failed, so the next worker turn can fix it.
export function failedCheckDetail(report) {
  return report.checks
    .filter(c => !c.passed)
    .map(c => `${c.name}: ${c.error || 'failed'}${c.logTail ? `\nLast output:\n${c.logTail}` : ''}`)
    .join('\n')
    .slice(0, 2200);
}
export function verificationPhase(project, phase, ticket) {
  return (
    (!project.testProfile?.ticketIds?.length || project.testProfile.ticketIds.includes(ticket?.id)) &&
    project.testProfile?.enabled &&
    project.testProfile.autoVerify &&
    /^(?:(?:automated |local )?(?:verify|verification|tests?|testing|qa))$/i.test(phase?.name?.trim() ?? '') &&
    phase.assignment?.provider !== 'manual'
  );
}
// Reuse passing local evidence only for the same phase, plan, profile and file contents.
export async function currentVerification(project, ticket, phase, runs) {
  const relevant = runs.filter(r => r.ticketId === ticket.id && ['execute', 'verification'].includes(r.type)),
    latest = relevant.at(-1);
  const run = latest?.type === 'verification' ? latest : relevant.filter(r => r.type === 'verification').at(-1);
  // Recovery and post-build checks ran for an earlier phase; they stay valid while the plan, source and targets match.
  const recovery = Boolean(run?.recoveryOf || run?.postBuild);
  if (
    (!recovery && latest !== run) ||
    run?.type !== 'verification' ||
    run.status !== 'succeeded' ||
    !run.report?.passed ||
    (!recovery && run.phaseId !== phase?.id) ||
    run.revision !== ticket.revision
  )
    return null;
  const previous = run.context;
  if (
    previous?.project?.path !== project.path ||
    JSON.stringify(previous?.project?.testProfile) !== JSON.stringify(project.testProfile) ||
    JSON.stringify(
      previous?.ticket?.phases.map(p => (recovery ? { id: p.id, name: p.name, assignment: p.assignment } : p))
    ) !== JSON.stringify(ticket.phases.map(p => (recovery ? { id: p.id, name: p.name, assignment: p.assignment } : p)))
  )
    return null;
  try {
    const root = await realpath(project.path),
      profile = testProfile(project.testProfile);
    if (
      (run.report.tree &&
        run.report.tree !== treeFingerprint(await scanFolder(root, { goal: !!project.goalProject }))) ||
      (run.report.managedSource && run.report.managedSource !== (await collectSource(root, null)).hash) ||
      (await fingerprint(root, profile.sources)).sha256 !== run.report.source?.sha256 ||
      (await fingerprint(root, profile.targets)).sha256 !== run.report.targets?.sha256
    )
      return null;
    return run;
  } catch {
    return null;
  }
}
/**
 * Peyton's latest passing checks for this ticket's current revision, while the source and build
 * targets still match them. Handed to the next worker run so it inspects that build instead of
 * rebuilding it: a rebuild makes a new build that Peyton has to check again.
 * @returns {Promise<null | { runId: string, passedAt: string, source: string, targets: string, nativeBuild: string }>}
 */
export async function passingChecks(project, ticket, runs) {
  const run = runs
    .filter(r => r.ticketId === ticket?.id && r.type === 'verification' && r.revision === ticket.revision)
    .at(-1);
  if (!project?.path || !run || run.status !== 'succeeded' || !run.report?.passed) return null;
  try {
    const root = await realpath(project.path),
      profile = testProfile(project.testProfile);
    if (!profile) return null;
    const source = (await fingerprint(root, profile.sources)).sha256,
      targets = (await fingerprint(root, profile.targets)).sha256;
    if (
      (run.report.tree &&
        run.report.tree !== treeFingerprint(await scanFolder(root, { goal: !!project.goalProject }))) ||
      (run.report.managedSource && run.report.managedSource !== (await collectSource(root, null)).hash) ||
      source !== run.report.source?.sha256 ||
      targets !== run.report.targets?.sha256
    )
      return null;
    const nativeBuild = run.report.checks?.find(c => c.nativeBuild)?.nativeBuild ?? '';
    return { runId: run.id, passedAt: run.endedAt ?? run.startedAt, source, targets, nativeBuild };
  } catch {
    return null;
  }
}
export async function sameCandidateFiles(project, report) {
  const profile = testProfile(project.testProfile);
  const root = await realpath(project.path);
  return (
    profile?.enabled &&
    report?.managedSource === (await collectSource(root, null)).hash &&
    report.source?.sha256 === (await fingerprint(root, profile.sources)).sha256 &&
    report.targets?.sha256 === (await fingerprint(root, profile.targets)).sha256
  );
}
export async function evidenceFingerprint(project) {
  if (!project.path || !project.testProfile?.enabled) return null;
  try {
    const root = await realpath(project.path),
      profile = testProfile(project.testProfile);
    return hash(
      JSON.stringify({
        profile,
        source: (await fingerprint(root, profile.sources)).sha256,
        targets: (await fingerprint(root, profile.targets)).sha256
      })
    );
  } catch {
    return null;
  }
}
export async function capabilityRecoveryKey(project, ticket) {
  const profile = testProfile(project.testProfile);
  if (
    !profile?.enabled ||
    (!profile.native && ticket.executionBlocker?.request?.operation !== 'project_checks') ||
    !profile.sources.length ||
    (profile.ticketIds?.length && !profile.ticketIds.includes(ticket.id))
  )
    return null;
  const root = await realpath(project.path);
  const request = nativeRequest(ticket.executionBlocker);
  return hash(
    JSON.stringify({
      runner: verificationRunnerVersion,
      ...(ticket.executionBlocker?.request ? { operation: ticket.executionBlocker.request } : {}),
      ...(request.files.length ? { attachments: 2 } : {}),
      ...(project.autonomy === 'L4' && ticket.executionBlocker
        ? {
            ...(ticket.scopeRetryOf && ticket.scopeRetryOf === ticket.executionBlocker.runId ? { workerScope: 1 } : {}),
            recovery: request.referenceBuild ? 6 : request.historical ? 5 : request.builds.length === 1 ? 4 : 3,
            ...(request.referenceBuild || request.builds.length === 1
              ? { targets: (await fingerprint(root, profile.targets)).sha256 }
              : {})
          }
        : {}),
      ...(request.signed ? { signing: activeSigning(project)?.identitySha1 ?? null } : {}),
      project: project.id,
      ticket: ticket.id,
      phase: ticket.phases.find(p => p.status !== 'completed')?.id,
      revision: ticket.revision,
      profile,
      source: (await fingerprint(root, profile.sources)).sha256
    })
  );
}
export async function confined(root, path) {
  const full = resolve(root, path);
  const actual = await realpath(full);
  const rel = relative(root, actual);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || full !== actual || sensitive(rel))
    throw fail('Test paths must stay within the project without symlinks.');
  return actual;
}
async function fingerprint(root, paths) {
  const values = [];
  for (const path of paths) {
    const full = await confined(root, path);
    const info = await stat(full);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw fail('Fingerprint targets must be files under 32 MiB.');
    values.push({ path, sha256: hash(await readFile(full)), modifiedAt: info.mtime.toISOString() });
  }
  return { sha256: hash(JSON.stringify(values.map(v => [v.path, v.sha256]))), files: values };
}
// Reads stay broadly allowed so toolchains work, but credential stores, browser
// and mail profiles, iCloud copies and Peyton's own workspace and .env are denied.
// The test output directory is re-allowed last, in case it sits inside a denied path.
// In SBPL the last matching rule wins.
const PRIVATE_HOME_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.codex',
  '.docker',
  '.kube',
  '.config/gh',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Mail',
  'Library/Messages',
  'Library/Safari',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  'Library/Application Support/Peyton',
  'Library/Mobile Documents'
];
const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);
/**
 * Owner-facing reason a native smoke check failed. The app's own report.message (for example
 * "Native smoke timed out at step 9") is the most useful clue, so it is kept rather than replaced
 * by a generic "no valid report" line.
 * @param {{ passed?: boolean, exitCode?: number | null, error?: string }} result
 * @param {any} report
 * @param {boolean} valid
 */
export function nativeSmokeError(result, report, valid) {
  if (result.passed && valid) return '';
  const appMessage = typeof report?.message === 'string' ? clip(report.message.trim(), 500) : '';
  const failedCheck = Array.isArray(report?.checks)
    ? report.checks.find(c => c?.passed !== true && typeof c?.name === 'string')
    : undefined;
  const appReason = appMessage
    ? `the app reported: ${appMessage}`
    : failedCheck
      ? `the app's check "${clip(failedCheck.name, 200)}" failed`
      : '';
  if (result.error) return appReason ? `${result.error}; ${appReason}` : result.error;
  if (appReason) return `Native smoke failed: ${appReason}`;
  if (!report)
    return result.passed
      ? 'The app exited without writing a fresh report.json to PEYTON_TEST_OUTPUT_DIR; see native.log.'
      : `The app exited with code ${result.exitCode ?? 'unknown'} without writing a fresh report.json; see native.log.`;
  if (report.format !== 'peyton-native-smoke')
    return 'The app wrote report.json, but not in the "peyton-native-smoke" format.';
  if (report.passed !== true) return 'The app reported the smoke test as failed without a message.';
  if (!Array.isArray(report.checks) || !report.checks.length)
    return 'The app reported success but listed no checks, so the result cannot be trusted.';
  return `The app reported success but exited with code ${result.exitCode ?? 'unknown'}; see native.log.`;
}
const peytonRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/**
 * Per-user temp dir (`getconf DARWIN_USER_TEMP_DIR`, e.g. /private/var/folders/ab/xyz/T). WebKit
 * writes there through confstr() regardless of TMPDIR, so a native app using WKWebView cannot finish
 * its smoke test while that dir is write-denied. Only a realpath under /private/var/folders/ that
 * ends in /T is accepted; anything else returns '' and the sandbox stays unchanged.
 * @param {string} raw
 */
export function nativeTempDirFrom(raw) {
  const path = String(raw ?? '')
    .trim()
    .replace(/\/+$/, '');
  return /^\/private\/var\/folders\/[A-Za-z0-9_+-]{1,8}\/[A-Za-z0-9_+-]{8,64}\/T$/.test(path) ? path : '';
}
let nativeTempDirCache;
export async function darwinUserTempDir() {
  nativeTempDirCache ??= new Promise(done =>
    execFile('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { timeout: 5000 }, async (error, stdout) => {
      if (error) return done('');
      try {
        done(nativeTempDirFrom(await realpath(String(stdout).trim())));
      } catch {
        done('');
      }
    })
  );
  return await nativeTempDirCache;
}
export function sandboxPolicy(root, output, { home = homedir(), workspace = '', nativeTempDir = '' } = {}) {
  const quote = JSON.stringify;
  const tempDir = nativeTempDirFrom(nativeTempDir);
  const denied = [
    ...PRIVATE_HOME_PATHS.map(path => `(subpath ${quote(join(home, path))})`),
    ...(workspace ? [`(subpath ${quote(workspace)})`] : []),
    `(literal ${quote(join(peytonRoot, '.env'))})`
  ];
  return `(version 1) (allow default) (deny file-read* ${denied.join(' ')}) (allow file-read* (subpath ${quote(output)})) (deny file-write*) (allow file-write* (subpath ${quote(root)}) (subpath ${quote(output)}) (literal "/dev/null")${tempDir ? ` (subpath ${quote(tempDir)})` : ''}) (deny network*)`;
}
// Held code receives only the disposable source, system toolchain and
// scratch space. It cannot change the candidate or use the user's home.
function heldPolicy(root, output, build, readOnly, goal = false) {
  const sub = p => '(subpath ' + JSON.stringify(p) + ')';
  const read = [
    root,
    output,
    ...(goal
      ? [
          process.execPath,
          ...(process.execPath.startsWith('/opt/homebrew/')
            ? ['/opt/homebrew/Cellar', '/opt/homebrew/opt', '/opt/homebrew/lib']
            : [])
        ]
      : []),
    '/usr',
    '/bin',
    '/sbin',
    '/System',
    '/Library/Developer',
    '/Applications/Xcode.app',
    '/private/var/db/com.apple.security.cryptexd',
    '/private/var/db/timezone',
    '/private/var/db/xcode_select_link',
    '/private/etc',
    '/dev'
  ].map(sub);
  // Apple Bash falls back to the working folder when system temp is unavailable.
  const heredoc = build ? ' (require-all (subpath ' + JSON.stringify(root) + ') (regex #"/sh-thd-[0-9]+$"))' : '';
  return (
    '(version 1) (allow default) (deny network*) (deny file-read-data) (allow file-read-data (literal "/") ' +
    read.join(' ') +
    ') (deny file-read-data (subpath "/usr/local")) ' +
    (goal
      ? '(allow file-read-data (literal ' +
        JSON.stringify(process.execPath) +
        ') (literal "/opt/homebrew/etc/openssl@4/openssl.cnf") (literal "/opt/homebrew/etc/openssl@3/openssl.cnf") (literal "/usr/local/ssl/openssl.cnf")) '
      : '') +
    '(deny appleevent-send) (deny file-write*) (allow file-write* ' +
    sub(output) +
    ' ' +
    (readOnly ? '' : sub(join(root, 'build'))) +
    heredoc +
    ' (literal "/dev/null")) (deny process-exec (literal "/usr/bin/security") (literal "/usr/bin/osascript") (literal "/usr/bin/open")) (deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.secd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.pasteboard.1"))'
  );
}

export async function signedSmoke(executable, options) {
  return command([executable, '--smoke-test'], { ...options, native: true, timeoutSeconds: 60, onEvent: () => {} });
}
export async function heldCommand(argv, options) {
  return command(argv, { ...options, native: false, held: true, onEvent: () => {} });
}
async function command(
  argv,
  {
    root,
    output,
    signal,
    timeoutSeconds = 60,
    onEvent,
    native = false,
    connectorEnv = undefined,
    workspace = '',
    held = false,
    goal = false,
    readOnly = false,
    stdin = undefined,
    onStarted = undefined
  }
) {
  const linux = process.platform === 'linux';
  if (linux) {
    if (
      !held ||
      !goal ||
      !readOnly ||
      native ||
      (!(argv === moduleRunner && typeof stdin === 'string') &&
        (stdin !== undefined ||
          !['node', 'python'].some(runtime => isDeepStrictEqual(argv, goalTestProfile(runtime).commands[0].argv))))
    )
      throw Error('Linux supports only isolated Node.js and Python goal checks.');
  } else if (process.platform !== 'darwin')
    throw Error('This local command adapter currently requires macOS sandbox-exec.');
  signal.throwIfAborted();
  const home = join(output, 'home');
  const nodeGoal = goal && argv[0] === process.execPath;
  await mkdir(home, { recursive: true, mode: 0o700 });
  /** @type {NodeJS.ProcessEnv} */
  const env = withoutCredentials(
    held
      ? {
          PATH: (nodeGoal ? dirname(process.execPath) + ':' : '') + '/usr/bin:/bin:/usr/sbin:/sbin',
          LANG: 'en_US.UTF-8',
          PYTHONNOUSERSITE: '1',
          XCRUN_NO_CACHE: '1'
        }
      : process.env,
    {
      ...(native && connectorEnv ? connectorEnv : {}),
      HOME: home,
      CFFIXED_USER_HOME: home,
      TMPDIR: output,
      PYTHONDONTWRITEBYTECODE: '1',
      PEYTON_TEST_OUTPUT_DIR: output
    }
  );
  // Child test runners must not inherit Node's parent test-runner protocol.
  delete env.NODE_TEST_CONTEXT;
  onEvent({
    type: 'test_command',
    text: `${native ? 'Native smoke' : 'Sandboxed check'}: ${argv.join(' ').slice(0, 1000)}`
  });
  // Native mode only: WebKit needs the per-user temp dir. Network and every other path stay denied.
  const nativeTempDir = native ? await darwinUserTempDir() : '';
  return await new Promise(resolveResult => {
    const child = spawn(
      linux ? '/usr/bin/bwrap' : '/usr/bin/sandbox-exec',
      linux
        ? guestSandbox(root, argv)
        : [
            '-p',
            held
              ? heldPolicy(root, output, argv[0] === '/bin/bash', readOnly, nodeGoal)
              : sandboxPolicy(root, output, { workspace, nativeTempDir }),
            ...argv
          ],
      {
        cwd: root,
        env,
        stdio: [held && stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: true
      }
    );
    // Descriptor or process pressure can leave a failed spawn without
    // stdio. Attach the error listener before reading from any pipes.
    if (goal && !child.pid) {
      child.once('error', error =>
        resolveResult({
          passed: false,
          exitCode: null,
          log: '',
          runnerLog: '',
          error: error.message,
          spawnFailure: /** @type {NodeJS.ErrnoException} */ (error).code
        })
      );
      return;
    }
    if (held && stdin !== undefined) {
      child.stdin.on('error', () => {}); // Early exit is checked below.
      child.stdin.end(stdin);
    }
    if (held && onStarted) child.once('spawn', () => onStarted(child.pid));
    let outputText = '',
      timedOut = false,
      killTimer;
    const stop = () => {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }, 1000);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutSeconds * 1000);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const append = chunk => {
      outputText = (outputText + chunk.toString()).slice(-80000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    // Product output on the other stream must not displace or override the
    // runner's count. unittest reports on stderr, node --test on stdout.
    let runnerLog = '';
    if (goal)
      (nodeGoal ? child.stdout : child.stderr).on('data', chunk => {
        runnerLog = (runnerLog + chunk.toString()).slice(-8000);
      });
    let done = false;
    const finish = (code, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (held && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }
      signal.removeEventListener('abort', stop);
      resolveResult({
        passed: code === 0 && !signal.aborted && !timedOut,
        exitCode: code,
        log: outputText,
        ...(goal ? { runnerLog } : {}),
        error: error?.message ?? (timedOut ? 'Timed out' : signal.aborted ? 'Cancelled' : '')
      });
    };
    child.on('error', e => finish(null, e));
    child.on('close', (code, terminationSignal) =>
      finish(
        code,
        terminationSignal
          ? new Error(
              `Process terminated by ${terminationSignal}; inspect the saved log. This is not proof that a desktop display is unavailable.`
            )
          : null
      )
    );
    if (signal.aborted) stop();
  });
}
export async function staticServer(root) {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw Error('Read-only test server');
      const path = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      let full = resolve(root, '.' + path);
      if ((await stat(full)).isDirectory()) full = join(full, 'index.html');
      full = await confined(root, relative(root, full));
      const info = await stat(full);
      if (!info.isFile() || info.size > 8 * 1024 * 1024) throw Error('Invalid test asset');
      res.setHeader(
        'Content-Type',
        {
          '.html': 'text/html',
          '.js': 'text/javascript',
          '.mjs': 'text/javascript',
          '.css': 'text/css',
          '.json': 'application/json',
          '.png': 'image/png',
          '.svg': 'image/svg+xml'
        }[extname(full)] || 'application/octet-stream'
      );
      res.end(await readFile(full));
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', () => r(undefined)));
  return {
    url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
  };
}
export async function browserCheck(config, options) {
  if (isCustomerProfile(config)) {
    if (
      !options.goalDeployment ||
      !options.privateWeb ||
      !options.monitorOnly ||
      !options.exactOutcome ||
      options.teamHost
    )
      throw fail('Use a disposable private browser for customer examples.');
  } else config = browserProfile(config, relativePath, options.goalDeployment === true);
  const webRoot = config.webRoot
    ? config.webRoot === '.'
      ? options.root
      : await confined(options.root, config.webRoot)
    : null;
  // The goal journey uses the same asset types, size limits and response
  // policy as the deployed site, in a fresh browser context.
  const serve = options.teamHost
    ? async () => options.teamHost
    : options.goalDeployment
      ? async root => (await import('./goal-deployment.mjs')).serveGoalCheck(root, options.goalApi, options.privateWeb)
      : staticServer;
  return runBrowserChecks(config, { ...options, webRoot, serve });
}

export async function runVerification({
  objectiveJourney = '',
  customerOutcomes = [],
  moduleExamples = undefined,
  minimumGoalTests = 0,
  goalScopeError = '',
  unresolved = [],
  requiredEvidence = null,
  previousCheck = null,
  candidate = null,
  project,
  outputDirectory,
  signal,
  onEvent,
  commandImpl = command,
  connectorProbe = undefined,
  browserImpl = browserCheck,
  signingExec = undefined,
  signedDirectory = '',
  candidateGuard = undefined,
  workspace = '',
  buildStore = undefined,
  baselineRun = null,
  dataDir = ''
}) {
  let reservedBuild,
    managedSource,
    tree,
    nestedArtifacts = false;
  if (workspace) workspace = await realpath(workspace).catch(() => workspace);
  const profile = testProfile(project.testProfile);
  if (!profile?.enabled) throw fail('Configure and enable a project test profile first.');
  if (project.goalProject && !isDeepStrictEqual(profile, goalTestProfile(project.goalRuntime)))
    throw fail('The product regression test profile changed.', 409);
  const root = await realpath(project.path),
    output = join(root, '.peyton-test-output', randomUUID());
  if (project.goalProject || objectiveJourney) {
    await mkdir(dirname(output), { recursive: true, mode: 0o700 });
    if ((await realpath(dirname(output))) !== dirname(output)) throw fail('Invalid product test output folder.', 409);
  }
  await mkdir(output, { recursive: true, mode: 0o700 });
  const startedAt = new Date().toISOString(),
    checks = [],
    artifacts = [],
    warnings = [];
  let before,
    targets,
    regression = null,
    passed = true;
  const save = async (name, bytes) => {
    if (bytes.length > 4 * 1024 * 1024 || artifacts.reduce((n, a) => n + a.bytes, 0) + bytes.length > 6 * 1024 * 1024) {
      warnings.push(`${name}: evidence size limit reached`);
      return;
    }
    const id = randomUUID();
    await mkdir(join(outputDirectory, 'artifacts'), { recursive: true, mode: 0o700 });
    await writeFile(join(outputDirectory, 'artifacts', id + '.bin'), bytes, { mode: 0o600 });
    const image = name.endsWith('.png');
    artifacts.push({
      id,
      path: 'verification/' + name,
      filename: basename(name),
      kind: 'file',
      media: image ? 'image' : name.endsWith('.zip') ? 'download' : 'text',
      mime: image ? 'image/png' : 'application/octet-stream',
      bytes: bytes.length,
      sha256: hash(bytes)
    });
    return true;
  };
  let exactTargets,
    retained = false;
  try {
    if (project.goalProject && unresolved.length)
      throw Error(
        'Resolve the overlapping edits, keep each file and its original permissions, and remove all conflict markers before testing: ' +
          unresolved.join(', ')
      );
    before = await fingerprint(root, profile.sources);
    // Compare every file eligible to reach the owner, including files outside
    // the profile. A configured build may regenerate its declared targets.
    const inputTree = await scanFolder(root, { goal: !!project.goalProject || !!objectiveJourney });
    if (
      objectiveJourney &&
      !(project.privateApp && objectiveJourney === 'generate') &&
      inputTree['peyton.browser.json']?.sha256 !== objectiveJourney
    )
      throw Error('Restore the original browser checks before delivery.');
    // -B disables writes, but Python can still load pre-existing bytecode.
    if (
      project.goalProject &&
      project.goalRuntime === 'python' &&
      Object.keys(inputTree).some(path => /(?:^|\/)__pycache__\/|\.py[co]$/i.test(path))
    )
      throw Error('Remove Python bytecode and __pycache__ folders and use python3 -B for checks.');
    if (project.goalProject && baselineRun?.context?.ticket?.goalFinal && !inputTree['README.md']?.size)
      throw Error('Add README.md with exact product launch instructions and rerun checks.');
    if (buildStore && project.autonomy === 'L4' && project.integration && project.isolation === 'ticket')
      managedSource = (await collectSource(root, null)).hash;
    // A rebuild can increment the build number. For a named build, rerun
    // tests on the exact retained or worker-produced outputs and sign a fresh copy.
    const request = nativeRequest(requiredEvidence);
    const obstacle = desktopObstacle(request, profile);
    if (obstacle || request.unsupported) {
      passed = false;
      checks.push({
        name: 'Requested evidence',
        kind: 'required-evidence',
        passed: false,
        error: obstacle || 'A single run cannot provide this evidence.'
      });
    }
    const exact = passed && (request.builds.length === 1 || Boolean(request.referenceBuild));
    const prior = previousCheck?.report;
    const signing = activeSigning(project);
    const previousSignature = prior?.checks?.find(c => c.kind === 'code-signing' && c.passed);
    if (passed && request.historical) {
      const existing = await fingerprint(root, profile.targets);
      const identity = hash(JSON.stringify({ profile, source: before.sha256, targets: existing.sha256 }));
      const known =
        prior?.passed &&
        previousCheck.status === 'succeeded' &&
        previousCheck.context?.project?.path === project.path &&
        previousCheck.revision === candidate?.ticket?.revision &&
        prior.checks.some(c => c.kind === 'native-smoke' && c.passed && c.nativeBuild === request.historical) &&
        prior.source?.sha256 &&
        prior.source.sha256 !== before.sha256 &&
        prior.targets?.sha256 === existing.sha256 &&
        JSON.stringify(testProfile(previousCheck.context.project.testProfile)) === JSON.stringify(profile);
      if (
        !known ||
        !profile.commands.some(c => c.kind === 'build') ||
        !profile.targets.includes(profile.native?.executable) ||
        !candidate ||
        !freshCandidate({ ...candidate, project, fingerprint: identity }) ||
        (request.signed && !signing) ||
        (signing &&
          (previousSignature?.identitySha1 !== signing.identitySha1 ||
            previousSignature?.bundle !== signing.bundle ||
            !profile.native.executable.startsWith(signing.bundle + '/')))
      ) {
        passed = false;
        checks.push({
          kind: 'candidate-mismatch',
          passed: false,
          name: 'Changed source',
          error: 'The earlier report, current worker edits and approved build steps could not be matched.'
        });
      } else
        checks.push({
          kind: 'changed-source',
          passed: true,
          name: 'Rebuild changed worker source',
          runId: candidate.worker.id,
          previousRunId: previousCheck.id
        });
    }
    if (exact) {
      exactTargets = await fingerprint(root, profile.targets);
      const known =
        !request.referenceBuild &&
        prior?.checks?.some(c => c.kind === 'native-smoke' && c.passed && c.nativeBuild === request.builds[0]);
      const identity = hash(JSON.stringify({ profile, source: before.sha256, targets: exactTargets.sha256 }));
      const approved =
        profile.sources.length &&
        profile.targets.includes(profile.native?.executable) &&
        (!request.signed || signing) &&
        (!signing || profile.native?.executable.startsWith(signing.bundle + '/'));
      retained = Boolean(
        known &&
        prior.passed &&
        previousCheck.status === 'succeeded' &&
        (!candidate || previousCheck.revision === candidate.ticket.revision) &&
        previousCheck.context?.project?.path === project.path &&
        JSON.stringify(testProfile(previousCheck.context.project.testProfile)) === JSON.stringify(profile) &&
        before.sha256 === prior.source?.sha256 &&
        (!prior.managedSource || prior.managedSource === managedSource) &&
        exactTargets.sha256 === prior.targets?.sha256 &&
        (!signing ||
          (previousSignature?.bundleSha256 &&
            previousSignature.bundle === signing.bundle &&
            previousSignature.identitySha1 === signing.identitySha1))
      );
      if (
        !approved ||
        (!retained && (known || !candidate || !freshCandidate({ ...candidate, project, fingerprint: identity })))
      ) {
        passed = false;
        checks.push({
          name: 'Existing build identity',
          kind: 'candidate-mismatch',
          passed: false,
          error: 'Cannot reproduce the exact requested build from current checked files. No rebuild was attempted.'
        });
      } else
        checks.push({
          name: retained ? 'Existing checked build' : 'First check of worker build',
          kind: retained ? 'retained-build' : 'worker-build',
          passed: true,
          runId: retained ? previousCheck.id : candidate.worker.id
        });
    }
    for (const check of profile.commands) {
      if (!passed) break;
      if (exact && check.kind === 'build') continue;
      if (check.kind === 'build' && !reservedBuild)
        reservedBuild = await prepareBuild(buildStore, project, root, profile, signal);
      if (signal.aborted) throw Error('Cancelled');
      const start = () =>
        commandImpl(check.argv, {
          root,
          output,
          signal,
          onEvent,
          ...(project.goalProject ? { held: true, goal: true, readOnly: true } : {}),
          timeoutSeconds: check.timeoutSeconds,
          workspace
        });
      const result = project.goalProject ? await goalCheck(start, signal, onEvent) : await start();
      const tests = project.goalProject
        ? goalTestSignal(result.runnerLog ?? result.log, project.goalRuntime)
        : check.kind === 'test'
          ? testRunSignal(result.log)
          : null;
      if (result.passed && tests && (tests.status === 'zero' || (project.goalProject && tests.status !== 'observed'))) {
        result.passed = false;
        result.error =
          'The test command exited successfully but reported that no tests ran. Correct the test selection.';
      }
      if (project.goalProject && goalScopeError) {
        result.passed = false;
        result.error = goalScopeError;
      }
      if (project.goalProject && result.passed && tests?.count < minimumGoalTests) {
        result.passed = false;
        result.error =
          'Only ' +
          tests.count +
          ' regression tests passed. Restore the inherited coverage of at least ' +
          minimumGoalTests +
          ' passing tests.';
      }
      checks.push({
        name: check.name,
        kind: check.kind,
        passed: result.passed,
        exitCode: result.exitCode,
        ...(result.launchRetry ? { launchRetry: result.launchRetry } : {}),
        ...(result.spawnFailure ? { spawnFailure: result.spawnFailure } : {}),
        ...(tests ? { tests } : {}),
        ...(result.passed
          ? {}
          : {
              logTail: String(result.log ?? '').slice(-1500),
              failure: checkFailure({ kind: check.kind, exitCode: result.exitCode, error: result.error }, result.log)
            }),
        error:
          result.error ||
          (!result.passed
            ? `Exited with code ${result.exitCode ?? 'unknown'}; see command-${checks.length + 1}.log.`
            : '')
      });
      await save(`command-${checks.length}.log`, Buffer.from(result.log));
      if (!result.passed) {
        passed = false;
        break;
      }
    }
    if (passed && moduleExamples !== undefined) {
      passed = await checkModuleExamples(
        moduleExamples,
        inputTree,
        stdin =>
          heldCommand(moduleRunner, { root, output, signal, stdin, goal: true, readOnly: true, timeoutSeconds: 10 }),
        checks
      );
    }
    if (passed) {
      targets = await fingerprint(root, profile.targets);
      if (request.historical && targets.sha256 === prior.targets.sha256)
        throw Error('The approved build did not replace the previous targets.');
      if (exact && targets.sha256 !== exactTargets.sha256) throw Error('The retained build changed during checks.');
      // Optional signing runs outside the sandbox, by Peyton, only after every
      // command passed, and only with the identity the owner approved.
      let signedSmokeCopy = null;
      if (activeSigning(project) && signedDirectory) {
        if (candidateGuard) await candidateGuard.beforeSigning(checks);
        const signed = await signAfterChecks({
          root,
          project,
          output,
          keepDirectory: signedDirectory,
          expectedBundle: retained ? previousSignature?.bundleSha256 : undefined,
          signal,
          onEvent,
          ...(signingExec ? { exec: signingExec } : {})
        });
        checks.push(signed.check);
        if (signed.log) await save('signing.log', Buffer.from(signed.log));
        passed &&= signed.check.passed;
        signedSmokeCopy = signed.smokeCopy;
      }
      const bundlePrefix = activeSigning(project)?.bundle + '/';
      if (profile.native && passed) {
        // With signing on, the smoke test runs the signed copy, still sandboxed.
        const executable =
          signedSmokeCopy && profile.native.executable.startsWith(bundlePrefix)
            ? await confined(
                root,
                relative(root, join(signedSmokeCopy, profile.native.executable.slice(bundlePrefix.length)))
              )
            : await confined(root, profile.native.executable);
        if (candidateGuard) await candidateGuard.smokeCopy(signedSmokeCopy);
        // Earlier build and test commands cannot supply the signed smoke report.
        const nativeOutput = candidateGuard ? join(output, randomUUID().slice(0, 12)) : output;
        if (candidateGuard) await mkdir(nativeOutput, { mode: 0o700 });
        const probe = connectorProbe?.(nativeOutput);
        const result = await commandImpl([executable, '--smoke-test'], {
          ...(probe ? { connectorEnv: probe.env } : {}),
          root,
          output: nativeOutput,
          signal,
          onEvent,
          timeoutSeconds: 45,
          native: true,
          workspace
        });
        if (candidateGuard) await candidateGuard.smokeCopy(signedSmokeCopy);
        let report;
        try {
          report = JSON.parse(
            await readFile(await confined(root, relative(root, join(nativeOutput, 'report.json'))), 'utf8')
          );
        } catch {}
        const valid =
          report?.format === 'peyton-native-smoke' &&
          report.passed === true &&
          Array.isArray(report.checks) &&
          report.checks.length > 0 &&
          report.checks.every(c => c.passed === true);
        checks.push({
          name: 'Native application smoke',
          kind: 'native-smoke',
          ...(baselineRun?.unit && result.passed && valid
            ? { outputObservation: await inspectSmokeOutput(nativeOutput) }
            : {}),
          passed: result.passed && valid,
          exitCode: result.exitCode,
          assertionReport:
            report?.format === 'peyton-native-smoke' &&
            report.passed === false &&
            !result.error &&
            !/permission denied|sandbox:|out of memory|enospc|connection refused|timed out|disk full/i.test(
              result.log ?? ''
            ),
          details: report?.checks ?? [],
          nativeCoverage: typeof report?.coverage === 'string' ? report.coverage.slice(0, 2000) : '',
          connectorFixturePassed:
            report?.checks?.some(
              check =>
                check.name === 'App connector saves a demo attachment without mailbox changes' && check.passed === true
            ) === true,
          connectorSaveAsFixturePassed:
            report?.checks?.some(
              check => check.name === 'App connector saves through the app Save As action' && check.passed === true
            ) === true,
          nativeBuild: typeof report?.build === 'string' ? report.build.slice(0, 100) : '',
          nativeVersion: typeof report?.version === 'string' ? report.version.slice(0, 100) : '',
          error: nativeSmokeError(result, report, valid)
        });
        passed &&= result.passed && valid;
        if (probe && passed) {
          const compatible = probe.accepts(report);
          checks.push({
            name: 'One-shot and scoped connector handshakes',
            kind: 'connector-compatibility',
            passed: compatible,
            ...(compatible
              ? {}
              : {
                  error: 'Missing or mismatched offline connector replies.',
                  failure: checkFailure({ kind: 'connector-compatibility' })
                })
          });
          passed &&= compatible;
        }
        if (passed && reservedBuild && String(report.build) !== String(reservedBuild))
          throw fail('The native application did not report its reserved project build number.');
        if (passed && profile.native.desktop) {
          const trace = await desktopCheck(
            profile.native.desktop,
            report,
            async name => {
              const file = await confined(root, relative(root, join(nativeOutput, name)));
              if (!file.startsWith(nativeOutput + '/') || (await stat(file)).size > 2 * 1024 * 1024)
                throw Error('Invalid desktop frame.');
              return readFile(file);
            },
            save
          );
          checks.push(trace);
          passed &&= trace.passed;
        }
        await save('native.log', Buffer.from(result.log));
        if (report) {
          await save('native-report.json', Buffer.from(JSON.stringify(report, null, 2)));
          const attachments = Array.isArray(report.attachments) ? report.attachments : [];
          if (attachments.length > 32) warnings.push('Native attachment count limit reached.');
          for (const entry of attachments.slice(0, 32)) {
            const name = entry?.file;
            try {
              if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\.(?:png|json)$/.test(name))
                throw Error('Invalid attachment name');
              const path = await confined(root, relative(root, join(nativeOutput, name)));
              if (!path.startsWith(nativeOutput + '/') || (await stat(path)).size > 4 * 1024 * 1024)
                throw Error('Attachment outside output or too large');
              const bytes = await readFile(path);
              if (request.files.includes(name)) screenshotPNG(bytes);
              await save('native-' + name, bytes);
            } catch {
              warnings.push('Native supplemental evidence unavailable or rejected');
            }
          }
        }
        try {
          await save(
            'native.png',
            await readFile(await confined(root, relative(root, join(nativeOutput, 'screenshot.png'))))
          );
        } catch {
          warnings.push('Native screenshot unavailable');
        }
      }
      const webGoal =
        !!objectiveJourney ||
        (project.goalProject && project.goalWeb && (!baselineRun || baselineRun.context?.ticket?.goalFinal));
      if ((profile.browser || webGoal) && passed) {
        if (objectiveJourney) {
          const { screenPrivateAssets } = await import('./adoption.mjs');
          await screenPrivateAssets(root, dataDir, inputTree, project.privateApp === true);
        }
        const browser = webGoal ? await goalBrowserProfile(root, inputTree) : profile.browser;
        if (
          objectiveJourney &&
          !browser.steps.some(s => ['click', 'fill', 'press', 'select', 'check', 'uncheck'].includes(s.action))
        )
          throw Error('Include a real interaction before checking the outcome.');
        const feedbackStart =
          objectiveJourney && project.privateApp ? await appendFeedbackSteps(root, inputTree, browser) : 0;
        const options = {
          feedbackStart,
          root,
          output,
          signal,
          onEvent,
          measureLayout: !!webGoal,
          requireOutcome: !!webGoal,
          goalDeployment: !!webGoal,
          ...(objectiveJourney ? { privateWeb: true } : {}),
          ...(webGoal && (project.goalApi || objectiveJourney) ? { goalApi: true } : {})
        };
        const teamGoal =
          webGoal &&
          project.goalPersistent &&
          project.goalApi &&
          (project.goalSelfHosted || project.goalCloud) &&
          !objectiveJourney;
        const result =
          objectiveJourney || teamGoal
            ? await resilientBrowser(browserImpl, browser, options)
            : await browserImpl(browser, options);
        if (
          webGoal &&
          result.passed &&
          !browser.viewports.every(v => result.viewports?.some(r => r.name === v.name && r.passed))
        )
          throw Error('Missing desktop or mobile evidence for the web product.');
        checks.push({ name: 'Browser interactions', kind: 'browser-ui', ...result });
        passed &&= result.passed;
        if (passed && teamGoal) {
          const { verifyTeam } = await import('./team-verification.mjs');
          const team = await verifyTeam(browser, options, browserImpl);
          checks.push(team);
          passed &&= team.passed;
        }
        for (const [index, customerOutcome] of customerOutcomes.entries()) {
          if (!passed || !objectiveJourney || !project.privateApp) break;
          const replay = await resilientBrowser(browserImpl, customerProfile(customerOutcome), {
            ...options,
            feedbackStart: 0,
            measureLayout: false,
            monitorOnly: true,
            exactOutcome: true
          });
          const check = outcomeCheck(customerOutcome, replay);
          checks.push({
            ...check,
            name: 'Customer task ' + (index + 1) + ' · ' + customerOutcome.task,
            ...(replay.recovery ? { recovery: replay.recovery } : {}),
            ...(replay.startupFailed ? { startupFailed: true, error: 'The independent browser could not start.' } : {})
          });
          passed &&= check.passed;
        }
        // Screenshots first, so traces cannot use up the evidence budget before the owner-visible images are saved.
        const evidence = [...(result.evidenceFiles ?? ['browser.png', 'browser-trace.zip'])].sort(
          (a, b) => Number(!String(a).endsWith('.png')) - Number(!String(b).endsWith('.png'))
        );
        for (const name of evidence)
          try {
            if (typeof name !== 'string' || !/^browser[a-z0-9._-]*\.(?:png|json|zip)$/.test(name))
              throw Error('Invalid browser evidence name');
            const file = await confined(root, relative(root, join(output, name)));
            if (!file.startsWith(output + '/') || (await stat(file)).size > 4 * 1024 * 1024)
              throw Error('Browser evidence outside output or too large');
            await save(name, await readFile(file));
          } catch {
            warnings.push(String(name).slice(0, 100) + ' unavailable or rejected');
          }
      }
      if (profile.regression && baselineRun && dataDir) {
        regression = await regressionProof({
          root,
          config: profile.regression,
          baselineRun,
          dataDir,
          command: commandImpl,
          signal,
          workspace,
          onEvent
        });
        if (regression.status !== 'proven') warnings.push(`Regression proof: ${regression.reason}`);
      }
      if (
        (managedSource && managedSource !== (await collectSource(root, null)).hash) ||
        before.sha256 !== (await fingerprint(root, profile.sources)).sha256
      )
        throw Error('Source files changed during verification');
      if (targets.sha256 !== (await fingerprint(root, profile.targets)).sha256)
        throw Error('Build targets changed during verification');
      const finalTree = await scanFolder(root, { goal: !!project.goalProject || !!objectiveJourney });
      tree = treeFingerprint(finalTree);
      // Fixtures can store host artifacts inside their temporary project. Ignore
      // only the exact files just emitted here when checking for source mutation.
      const saved = new Set();
      if (artifacts.length) {
        const directory = await realpath(join(outputDirectory, 'artifacts'));
        nestedArtifacts = directory.startsWith(root + '/');
        if (nestedArtifacts) for (const item of artifacts) saved.add(relative(root, join(directory, item.id + '.bin')));
      }
      const inputs = files =>
        Object.entries(files).filter(([path]) => !profile.targets.includes(path) && !saved.has(path));
      if (treeFingerprint(inputs(inputTree)) !== treeFingerprint(inputs(finalTree)))
        throw Error('Source files changed during verification');
    }
  } catch (error) {
    passed = false;
    checks.push({ name: 'Verification setup/integrity', kind: 'setup', passed: false, error: error.message });
  } finally {
    await rm(output, { recursive: true, force: true });
  }
  const report = {
    version: 1,
    candidateId: randomUUID(),
    ...(managedSource ? { managedSource } : {}),
    ...(tree ? { tree } : {}),
    ...(reservedBuild ? { reservedBuild } : {}),
    runnerVersion: verificationRunnerVersion,
    startedAt,
    endedAt: new Date().toISOString(),
    passed: passed && !signal.aborted,
    checks,
    ...(regression ? { regression } : {}),
    source: before,
    targets,
    coverage: checks.some(c => c.kind === 'desktop-interactions')
      ? 'native-smoke + desktop-interactions' + (profile.browser ? ' + browser-ui' : '')
      : checks.some(c => c.kind === 'native-smoke')
        ? checks.some(c => c.kind === 'browser-ui')
          ? 'native-smoke + browser-ui'
          : 'native-smoke'
        : checks.some(c => c.kind === 'browser-ui')
          ? 'browser-ui'
          : 'command-tests',
    limitations: [
      ...(checks.some(c => c.kind === 'native-smoke')
        ? [
            'Native smoke exercises app-owned logic and rendering. It does not independently verify every mouse/keyboard interaction; no Xcode UI test was run.'
          ]
        : profile.native
          ? ['Native smoke was not run because an earlier check failed.']
          : []),
      ...(profile.browser && !checks.some(c => c.kind === 'browser-ui')
        ? ['Browser interactions were not run because an earlier check failed.']
        : [])
    ],
    warnings
  };
  if (requiredEvidence && report.passed) {
    const gap = evidenceGap(requiredEvidence, { report, artifacts });
    if (gap) {
      report.passed = false;
      checks.push({ kind: 'required-evidence', name: 'Requested evidence', passed: false, error: gap });
    }
  }
  await save('report.json', Buffer.from(JSON.stringify(report, null, 2)));
  if (report.passed && nestedArtifacts)
    report.tree = treeFingerprint(await scanFolder(root, { goal: !!project.goalProject }));
  return { report, artifacts, artifactWarnings: warnings };
}

export async function previewTestProfile(project) {
  if (!project.path) throw fail('Save a project folder before loading its test plan.');
  const root = await realpath(project.path);
  let file;
  try {
    file = await confined(root, 'peyton.test-profile.json');
  } catch (error) {
    if (error.code === 'ENOENT')
      throw fail('No generated test plan was found. Ask Peyton to prepare browser checks for this project first.');
    throw error;
  }
  const info = await stat(file);
  if (!info.isFile() || info.size > 40000) throw fail('The generated test plan must be a JSON file under 40 KB.');
  let value;
  try {
    value = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw fail('The generated test plan contains invalid JSON.');
  }
  const profile = testProfile(value);
  if (!profile) throw fail('The generated test plan contains no checks. Ask Peyton to prepare the plan again.');
  return { profile, manifestSha256: hash(await readFile(file)), source: 'peyton.test-profile.json' };
}
export async function browserSetup() {
  let browser;
  try {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({
      ...(process.platform === 'linux'
        ? { executablePath: '/usr/bin/chromium', chromiumSandbox: true }
        : { channel: 'chrome' }),
      headless: true,
      timeout: 10000
    });
    return {
      available: true,
      version: browser.version(),
      message: 'Chrome is ready. Tests use fresh isolated sessions; your existing browser login is not reused.'
    };
  } catch {
    return {
      available: false,
      message:
        process.platform === 'linux'
          ? 'Chromium could not start. Check the Debian browser and sandbox configuration.'
          : 'Chrome could not start. Install Google Chrome in Applications, then check setup again. No browser download or model call was started.'
    };
  } finally {
    await browser?.close().catch(() => {});
  }
}

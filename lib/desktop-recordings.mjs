import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join, basename, isAbsolute } from 'node:path';
import { mkdir, mkdtemp, realpath, readdir, readFile, writeFile, rm, stat, cp, lstat } from 'node:fs/promises';
import { fail, now, id } from './store.mjs';
import { workspacePaths } from './ticket-workspace.mjs';
import { ticketView } from './ticket-folder.mjs';
import { confined, evidenceFingerprint, sandboxPolicy, darwinUserTempDir } from './verification.mjs';
import { desktopCheck, desktopPlan } from './desktop-checks.mjs';
import { nativeRequest } from './native-recovery.mjs';

const exec = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const maxBytes = 64 * 1024 * 1024;
const invalid = () => fail('The recording, app build or ticket changed. Review the current copy.', 409);
const key = clip => 'recording:' + clip.id;
export function recordingScope(ticket, project) {
  return Boolean(
    ticket &&
    project &&
    project.id === ticket.projectId &&
    ticket.workspace === project.workspace &&
    project.isolation === 'ticket' &&
    project.folderAccess?.mode === 'read-write' &&
    project.folderAccess.path === project.path &&
    ticket.workCopy?.status === 'active' &&
    ticket.workCopy.folder === project.path &&
    !ticket.deletedAt &&
    ticket.status !== 'done' &&
    !ticket.appConnector &&
    !ticket.liveConfirmation &&
    project.testProfile?.enabled &&
    project.testProfile?.native?.executable &&
    (!project.testProfile.ticketIds?.length || project.testProfile.ticketIds.includes(ticket.id))
  );
}
export function recordingBuilds(block) {
  const text = [block?.reason, block?.nextAction].join(' ');
  const pair = /\bbuilds\s+#?(\d+)\s+(?:and|vs\.?|to)\s+#?(\d+)\b/i.exec(text);
  return [...new Set([...(pair?.slice(1) ?? []), ...Array.from(text.matchAll(/\bbuild\s+#?(\d+)\b/gi), m => m[1])])];
}
export async function bundleHash(root) {
  const files = await readdir(root, { recursive: true });
  if (files.length > 8000) throw invalid();
  const hash = createHash('sha256');
  let total = 0;
  for (const path of files.sort()) {
    const full = join(root, path),
      info = await lstat(full);
    if (info.isDirectory()) continue;
    if (!info.isFile() || info.nlink !== 1 || (total += info.size) > 512 * 1024 * 1024) throw invalid();
    hash.update(JSON.stringify([path, info.mode, digest(await readFile(full))]));
  }
  return hash.digest('hex');
}
async function identity(dataDir, project, ticket, bundle, build) {
  if (
    !recordingScope(ticket, project) ||
    typeof bundle !== 'string' ||
    isAbsolute(bundle) ||
    !bundle.endsWith('.app') ||
    bundle.split('/').some(p => !p || p === '..' || p === '.') ||
    typeof build !== 'string' ||
    !/^\d{1,15}$/.test(build)
  )
    throw invalid();
  const view = ticketView(project, ticket);
  const root = workspacePaths(dataDir, project.id, ticket.id, project.path).tree;
  const executable = project.testProfile.native.executable;
  if (
    root !== view.path ||
    (!executable.endsWith('/' + basename(bundle) + '/Contents/MacOS/' + basename(executable)) &&
      executable !== basename(bundle) + '/Contents/MacOS/' + basename(executable))
  )
    throw invalid();
  const app = await confined(root, bundle);
  const plist = await confined(app, 'Contents/Info.plist');
  const read = async field =>
    (await exec('/usr/libexec/PlistBuddy', ['-c', 'Print :' + field, plist], { timeout: 5000 })).stdout.trim();
  if ((await read('CFBundleVersion')) !== build || (await read('CFBundleExecutable')) !== basename(executable))
    throw invalid();
  await confined(app, 'Contents/MacOS/' + basename(executable));
  await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { timeout: 15000 });
  const fingerprint = await evidenceFingerprint(view);
  if (!fingerprint) throw invalid();
  return {
    app,
    executable: basename(executable),
    bundleSha256: await bundleHash(app),
    fingerprint,
    identifier: await read('CFBundleIdentifier')
  };
}
export function relevantRecording(c, t) {
  return (
    c.ticketId === t.id &&
    c.projectId === t.projectId &&
    c.revision === t.revision &&
    c.blockerId === t.executionBlocker?.runId
  );
}
export async function recordingBytes(dataDir, clip) {
  if (!/^[a-f0-9-]{36}$/.test(clip.id)) throw invalid();
  const file = await confined(await realpath(dataDir), 'recordings/' + clip.id + '.mp4');
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes || info.size !== clip.bytes) throw invalid();
  const bytes = await readFile(file);
  if (bytes.toString('ascii', 4, 8) !== 'ftyp' || digest(bytes) !== clip.sha256) throw invalid();
  return bytes;
}
export async function validateRecording(dataDir, p, t, c) {
  if (!relevantRecording(c, t) || !Number.isFinite(c.seconds) || c.seconds < 1 || c.seconds > 123) throw invalid();
  const proof = await identity(dataDir, p, t, c.bundle, c.build);
  if (c.bundleSha256 !== proof.bundleSha256 || c.fingerprint !== proof.fingerprint || c.identifier !== proof.identifier)
    throw invalid();
  await recordingBytes(dataDir, c);
}
export function matchingClips(ticket, settings) {
  const blocker = ticket.executionBlocker,
    required = nativeRequest(blocker);
  if (!blocker || (!required.recording && !required.comparison)) return [];
  const builds = recordingBuilds(blocker);
  const rows = settings.filter(r => r.id.startsWith('recording:') && relevantRecording(r, ticket)).map(r => r.clip);
  const selected = builds.length ? builds.map(build => rows.findLast(c => c.build === build)) : rows.slice(-1);
  if (
    !selected.length ||
    selected.some(c => !c) ||
    (required.comparison && selected.length !== 2) ||
    new Set(selected.map(c => c.identifier)).size !== 1 ||
    new Set(selected.map(c => c.fingerprint)).size !== 1 ||
    new Set(selected.map(c => c.sha256)).size !== selected.length ||
    new Set(selected.map(c => c.bundleSha256)).size !== selected.length
  )
    return [];
  return selected;
}
export async function verifySelectedClips(app, project, selection) {
  const reviewed = new Map();
  if (project.autonomy !== 'L4' || !Array.isArray(selection)) return reviewed;
  const settings = app.store.all('local_settings');
  for (const item of selection) {
    if (!item?.ticketId) continue;
    const t = app.store.get('tickets', item.ticketId);
    if (t.projectId !== project.id) throw invalid();
    const clips = matchingClips(t, settings);
    if (!clips.length) continue;
    for (const clip of clips) await validateRecording(app.dataDir, project, t, clip);
    reviewed.set(
      t.id,
      clips.map(c => c.id)
    );
  }
  return reviewed;
}

// Only the recorder process writes this file. A clip is evidence for human
// review. It can never create a passing check, permission or owner answer.
export async function registerClip(app, ticketId, body, steps = []) {
  const t = app.store.get('tickets', ticketId),
    p = app.store.get('projects', t.projectId);
  const { id, bundle, build, bundleSha256, identifier, sha256, bytes, seconds, fingerprint, revision, blockerId } =
    body;
  const clip = {
    id,
    steps,
    ticketId,
    projectId: p.id,
    bundle,
    build,
    bundleSha256,
    identifier,
    sha256,
    bytes,
    seconds,
    fingerprint,
    revision,
    blockerId,
    at: now()
  };
  await validateRecording(app.dataDir, p, t, clip);
  if (
    app.store.get('tickets', t.id).updatedAt !== t.updatedAt ||
    app.store.get('projects', p.id).updatedAt !== p.updatedAt ||
    app.store.all('local_settings').some(s => s.id === key(clip))
  )
    throw invalid();
  app.store.put('local_settings', { id: key(clip), ticketId, projectId: p.id, revision, blockerId, clip });
  return clip;
}

export async function observedSteps(plan, build, output) {
  const bounded = async name => {
    const file = await confined(output, name);
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw invalid();
    return readFile(file);
  };
  const report = JSON.parse((await bounded('report.json')).toString('utf8'));
  if (report.format !== 'peyton-native-smoke' || report.build !== build || report.passed !== true) throw invalid();
  const hashes = [];
  const result = await desktopCheck(plan, report, bounded, async (_name, bytes) => {
    hashes.push(digest(bytes));
    return true;
  });
  if (!result.passed) throw fail(result.error, 409);
  return result.steps.map((s, i) => ({ ...s, sha256: hashes[i] }));
}
export async function compileRecorder(recorder, signal = undefined) {
  await exec(
    '/usr/bin/swiftc',
    [
      '-parse-as-library',
      fileURLToPath(new URL('../scripts/desktop/RecordWindow.swift', import.meta.url)),
      '-o',
      recorder
    ],
    { timeout: 90000, signal }
  );
}
export async function recordProcess(recorder, pid, movie, seconds, signal = undefined) {
  const { stdout } = await exec(recorder, [String(pid), movie, String(seconds)], {
    timeout: (seconds + 25) * 1000,
    signal
  });
  const duration = Number(/duration=([\d.]+)/.exec(stdout)?.[1]);
  if (!Number.isFinite(duration) || duration < 1 || duration > seconds + 3 || (await stat(movie)).size > maxBytes)
    throw invalid();
  return duration;
}

export async function captureClip(dataDir, p, t, bundle, build, seconds, automated = false) {
  const plan = automated ? desktopPlan(p.testProfile?.native?.desktop) : null;
  if (automated && !plan) throw fail('Configure the offline interaction plan first.');
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 120) throw fail('Choose 5–120 seconds.');
  const proof = await identity(dataDir, p, t, bundle, build);
  const temp = await realpath(await mkdtemp(join('/private/tmp', 'peyton-record-')));
  const work = join(temp, 'app'),
    output = join(temp, 'home'),
    copy = join(work, basename(bundle));
  const movie = join(temp, 'capture.mp4'),
    recorder = join(temp, 'recorder');
  let child;
  try {
    await mkdir(work);
    await mkdir(output);
    await cp(proof.app, copy, { recursive: true, preserveTimestamps: true });
    if ((await bundleHash(copy)) !== proof.bundleSha256) throw invalid();
    await compileRecorder(recorder);
    const env = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      ...(automated ? { PEYTON_TEST_OUTPUT_DIR: output } : {}),
      HOME: output,
      CFFIXED_USER_HOME: output,
      TMPDIR: output,
      PYTHONDONTWRITEBYTECODE: '1',
      LANG: 'en_US.UTF-8'
    };
    const policy =
      sandboxPolicy(work, output, { workspace: dataDir, nativeTempDir: await darwinUserTempDir() }) +
      ' (deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.secd") (global-name "com.apple.securityd.xpc"))';
    child = spawn(
      '/usr/bin/sandbox-exec',
      ['-p', policy, join(copy, 'Contents/MacOS', proof.executable), ...(automated ? ['--smoke-test'] : [])],
      {
        cwd: work,
        env,
        stdio: 'ignore',
        timeout: (seconds + 30) * 1000
      }
    );
    await new Promise((resolve, reject) => {
      child.once('spawn', () => resolve(true));
      child.once('error', reject);
    });
    const duration = await recordProcess(recorder, child.pid, movie, seconds);
    if ((await bundleHash(copy)) !== proof.bundleSha256) throw invalid();
    if (automated && child.exitCode !== 0) throw fail('The recorded smoke run did not finish successfully.', 409);
    const steps = plan ? await observedSteps(plan, build, output) : [];
    const bytes = await readFile(movie),
      clipId = id();
    await mkdir(join(dataDir, 'recordings'), { recursive: true, mode: 0o700 });
    if ((await realpath(join(dataDir, 'recordings'))) !== join(await realpath(dataDir), 'recordings')) throw invalid();
    await writeFile(join(dataDir, 'recordings', clipId + '.mp4'), bytes, { mode: 0o600, flag: 'wx' });
    return {
      id: clipId,
      steps,
      ticketId: t.id,
      projectId: p.id,
      revision: t.revision,
      blockerId: t.executionBlocker?.runId,
      bundle,
      build,
      seconds: duration,
      identifier: proof.identifier,
      bundleSha256: proof.bundleSha256,
      fingerprint: proof.fingerprint,
      bytes: bytes.length,
      sha256: digest(bytes)
    };
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          resolve(true);
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    }
    await rm(temp, { recursive: true, force: true });
  }
}

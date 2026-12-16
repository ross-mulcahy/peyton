import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { digest, loadDraft } from './conflict-draft.mjs';
import { bundleHash, compileRecorder, recordProcess } from './desktop-recordings.mjs';
import { desktopCheck } from './desktop-checks.mjs';
import { inputsFor } from './integration-group.mjs';
import { outcomeScope } from './mission-budget.mjs';
import { fail, id } from './store.mjs';
import { scanFolder } from './ticket-workspace.mjs';
import { screenshotPNG } from './ticket-images.mjs';
import { confined, heldCommand, testProfile } from './verification.mjs';

const exec = promisify(execFile);
const changed = () => fail('The desktop preview or its inputs changed. Run the selected checks again.', 409);

// A profile can select the checked-in build script and a single app. It
// cannot supply launch arguments, signing identities or an external path.
export function readinessPlan(project) {
  const profile = testProfile(project.testProfile);
  const builds = profile?.commands.filter(c => c.kind === 'build');
  const executable = profile?.native?.executable;
  const app = executable?.match(/^build\/([\w][\w .-]*\.app)\/Contents\/MacOS\/([\w][\w .-]*)$/);
  if (
    project.testProfile?.enabled !== true ||
    !profile?.enabled ||
    profile.browser ||
    !app ||
    builds.length !== 1 ||
    !isDeepStrictEqual(builds[0].argv, ['/bin/bash', 'build.sh']) ||
    !profile.sources.includes('build.sh') ||
    !profile.targets.includes(executable) ||
    !profile.targets.every(t => t.startsWith('build/' + app[1] + '/Contents/'))
  )
    return;
  return {
    build: builds[0],
    bundle: app[1],
    binary: app[2],
    targets: profile.targets,
    desktop: profile.native.desktop
  };
}

export function previewInputs(project, entries, files) {
  return digest(
    JSON.stringify([
      project.id,
      project.workspace,
      outcomeScope(project),
      files,
      entries.map(({ ticket, changes }) => [ticket, changes])
    ])
  );
}

async function regular(root, file, limit) {
  const path = await confined(root, file);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > limit) throw changed();
  return readFile(path);
}
async function inspect(app, plan, signal) {
  const hash = await bundleHash(app);
  const plist = await confined(app, 'Contents/Info.plist');
  const binary = await confined(app, 'Contents/MacOS/' + plan.binary);
  const options = { signal, timeout: 15000, maxBuffer: 16384 };
  const field = async name =>
    (await exec('/usr/libexec/PlistBuddy', ['-c', 'Print :' + name, plist], options)).stdout.trim();
  const version = await field('CFBundleShortVersionString'),
    build = await field('CFBundleVersion');
  if (
    !/^\d{1,15}$/.test(build) ||
    !/^\d[\w.+-]{0,63}$/.test(version) ||
    (await field('CFBundleExecutable')) !== basename(binary)
  )
    throw changed();
  await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], options);
  const signature = await exec('/usr/bin/codesign', ['-dv', app], options);
  if (!/^Signature=adhoc$/m.test(signature.stderr)) throw changed();
  return { hash, build, version };
}

export function nativeResult(report, identity) {
  const checks = report?.checks;
  if (
    report?.format !== 'peyton-native-smoke' ||
    report.passed !== true ||
    report.build !== identity.build ||
    report.version !== identity.version ||
    !Array.isArray(checks) ||
    !checks.length ||
    checks.length > 1000 ||
    !checks.every(c => c?.passed === true && typeof c.name === 'string' && c.name.trim())
  )
    throw changed();
  return checks.length;
}

async function smoke(root, plan, identity, temp, signal, record) {
  const folder = await confined(root, plan.bundle);
  const executable = await confined(folder, 'Contents/MacOS/' + plan.binary);
  const output = join(temp, 'output'),
    movie = join(temp, 'capture.mp4'),
    recorder = join(temp, 'recorder');
  const canRecord =
    record &&
    (await compileRecorder(recorder, signal).then(
      () => true,
      () => false
    ));
  let recording;
  const result = await heldCommand([executable, '--smoke-test'], {
    root,
    output,
    readOnly: true,
    signal,
    timeoutSeconds: 90,
    onStarted: pid => {
      if (canRecord) recording = recordProcess(recorder, pid, movie, 90, signal).catch(() => null);
    }
  });
  const seconds = await recording;
  if (!result.passed || signal.aborted || (await bundleHash(folder)) !== identity.hash) throw changed();
  const report = JSON.parse((await regular(output, 'report.json', 512 * 1024)).toString());
  const count = nativeResult(report, identity);
  const read = name => regular(output, name, 2 * 1024 * 1024);
  const frames = new Map();
  if (plan.desktop) {
    const check = await desktopCheck(plan.desktop, report, read, async (name, bytes) => {
      frames.set(name, bytes);
      return true;
    });
    if (!check.passed) throw changed();
  }
  const names = new Set(['screenshot.png']);
  for (const a of report.attachments ?? [])
    if (typeof a?.file === 'string' && /^[\w-]{1,80}\.png$/.test(a.file)) names.add(a.file);
  for (const file of names) {
    if (frames.size >= 12) break;
    try {
      frames.set(file, screenshotPNG(await read(file)).bytes);
    } catch (error) {
      if (file !== 'screenshot.png' || error.code !== 'ENOENT') throw error;
    }
  }
  if (!frames.size) throw changed();
  return { count, frames, seconds, video: seconds ? await regular(temp, 'capture.mp4', 64 * 1024 * 1024) : null };
}

// The app can only write its separate output folder. Copy the sealed
// bundle away from build products and source before starting any UI.
async function stage(app, plan, identity, dir, signal) {
  const dest = join(dir, plan.bundle);
  await mkdir(dir, { mode: 0o700 });
  await cp(app, dest, { recursive: true });
  if (!isDeepStrictEqual(await inspect(dest, plan, signal), identity)) throw changed();
  return dest;
}

export async function buildPreview({ dataDir, project, source, temp, inputs, current, signal }) {
  const plan = readinessPlan(project);
  let step = 'build';
  let folder;
  try {
    if (!plan || !(await current())) throw changed();
    const work = join(temp, 'compile');
    await cp(source, work, { recursive: true });
    await mkdir(join(work, 'build'));
    await confined(work, 'build.sh');
    const before = await scanFolder(source);
    const build = await heldCommand(plan.build.argv, {
      root: work,
      output: join(temp, 'build-output'),
      timeoutSeconds: plan.build.timeoutSeconds,
      signal
    });
    if (!build.passed || !isDeepStrictEqual(before, await scanFolder(work)) || !(await current())) throw changed();
    step = 'bundle verification';
    for (const target of plan.targets) if (!(await lstat(await confined(work, target))).isFile()) throw changed();
    const bundle = await confined(work, join('build', plan.bundle));
    const identity = await inspect(bundle, plan, signal);
    const root = join(temp, 'launch');
    const copy = await stage(bundle, plan, identity, root, signal);
    step = 'offline native checks';
    if (!(await current())) throw changed();
    const { count, frames, video, seconds } = await smoke(root, plan, identity, temp, signal, true);
    step = 'evidence verification';
    if (!(await current()) || signal.aborted) throw changed();
    const key = id();
    const data = await realpath(dataDir);
    await mkdir(join(data, 'review-builds'), { recursive: true, mode: 0o700 });
    const parent = await confined(data, 'review-builds');
    const dest = join(parent, key);
    await mkdir(dest, { mode: 0o700 });
    folder = dest;
    await stage(copy, plan, identity, join(dest, 'app'), signal);
    const images = [];
    for (const [name, bytes] of frames) {
      await writeFile(join(dest, name), bytes, { mode: 0o600, flag: 'wx' });
      images.push({ name, sha256: digest(bytes) });
    }
    if (video) await writeFile(join(dest, 'capture.mp4'), video, { mode: 0o600, flag: 'wx' });
    if (!(await current()) || signal.aborted) throw changed();
    return {
      ready: true,
      key,
      inputs,
      identity,
      count,
      images,
      steps: plan.desktop?.length ?? 0,
      recording: video ? { seconds, sha256: digest(video) } : null
    };
  } catch {
    if (folder) await rm(folder, { recursive: true, force: true });
    return { ready: false, step };
  }
}

export async function reviewBuild(app, projectId, key, file) {
  const mission = app.store.get('local_settings', 'autopilot:' + projectId);
  const receipt = mission.conflictRepair,
    preview = receipt?.preview;
  if (
    !mission.heldOnly ||
    mission.status !== 'stopped' ||
    !preview?.ready ||
    preview.key !== key ||
    !/^[-a-f0-9]{36}$/.test(key)
  )
    throw changed();
  const project = app.store.get('projects', projectId);
  const current = async () => {
    const p = app.store.get('projects', projectId);
    const tickets = mission.ticketIds.map(i => app.store.get('tickets', i));
    return (
      !app.closing &&
      !app.queue.preferences().paused &&
      app.store.get('local_settings', 'autopilot:' + projectId).runId === mission.runId &&
      previewInputs(p, await inputsFor(app, p, tickets), await scanFolder(p.path)) === preview.inputs
    );
  };
  const dir = await confined(await realpath(app.dataDir), 'review-builds/' + key);
  if (file !== 'replay') {
    const movie = file === 'capture.mp4';
    const media = movie ? preview.recording : preview.images.find(i => i.name === file);
    if (!media) throw changed();
    const bytes = await regular(dir, file, (movie ? 64 : 2) * 1024 * 1024);
    if (digest(bytes) !== media.sha256) throw changed();
    return bytes;
  }
  const saved = await loadDraft(app.dataDir, receipt.draft);
  const plan = readinessPlan(project);
  if (
    !plan ||
    saved.projectId !== projectId ||
    saved.runId !== receipt.draftRunId ||
    saved.fingerprint !== receipt.fingerprint ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    !(await current())
  )
    throw changed();
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-replay-')));
  try {
    const signal = AbortSignal.timeout(120000);
    const root = join(temp, 'launch');
    const bundle = await confined(dir, join('app', plan.bundle));
    if ((await bundleHash(bundle)) !== preview.identity.hash) throw changed();
    await stage(bundle, plan, preview.identity, root, signal);
    if (!(await current())) throw changed();
    const result = await smoke(root, plan, preview.identity, temp, signal, false);
    if (result.count !== preview.count || !(await current())) throw changed();
    return { passed: true, count: result.count };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

import { reserveBuilds } from './build-sequence.mjs';
// An operator pins a reviewed source tree and a specific verification contract
// outside the project. A ticket, backup or HTTP client cannot register a check.
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { compose } from './integration.mjs';
import { confined, runVerification, verificationPhase } from './verification.mjs';
import { activeSigning } from './code-signing.mjs';
import { checkPair, identify, nextPairNumber, reportedPair } from './build-comparison.mjs';
import { ticketView } from './ticket-folder.mjs';
import { workspacePaths } from './ticket-workspace.mjs';

const exec = promisify(execFile);
const sha = value => createHash('sha256').update(value).digest('hex');
const digest = value => sha(JSON.stringify(value));
function requireProof(ok) {
  if (!ok) throw Error('Native evidence did not match the reviewed contract.');
}

export function nativeCheckPath(dataDir, projectId, ticketId) {
  return join(
    homedir(),
    'Library',
    'Application Support',
    'Peyton',
    'Native Checks',
    digest([dataDir, projectId, ticketId]) + '.json'
  );
}
export function contractKey(project, ticket) {
  return digest([
    project.id,
    project.path,
    project.signing,
    project.testProfile,
    ticket.id,
    ticket.revision,
    ticket.requirements,
    ticket.acceptance,
    ticket.phases.map(p => [p.id, p.name, p.assignment]),
    ticket.workCopy?.path
  ]);
}
export function observationKey(pair, ticket) {
  const observation = reportedPair(pair, ticket);
  return observation ? digest([pair.pairId, pair.fingerprint, pair.builds, observation]) : null;
}
export function nativeContract(app, project, ticket) {
  try {
    if (
      process.platform !== 'darwin' ||
      !app.dataDir ||
      !activeSigning(project) ||
      project.signing.entitlements ||
      project.signing.identityKind !== 'apple-development'
    )
      return;
    const path = nativeCheckPath(app.dataDir, project.id, ticket.id);
    if (realpathSync(path) !== path) return;
    for (const name of [dirname(path), path]) {
      const stat = lstatSync(name);
      if (
        stat.uid !== process.getuid() ||
        (stat.mode & 0o077) !== 0 ||
        (name === path && (!stat.isFile() || stat.size > 16384 || stat.nlink !== 1))
      )
        return;
    }
    const spec = JSON.parse(readFileSync(path, 'utf8'));
    if (
      spec.version !== 1 ||
      spec.contract !== contractKey(project, ticket) ||
      !project.testProfile.sources.includes(spec.edit.file) ||
      !/^[\w.-]+$/.test(spec.identifier) ||
      !/^[\w -]{1,100}$/.test(spec.appName) ||
      !/^[a-f0-9]{64}$/.test(spec.tree) ||
      !spec.audit?.exceptions ||
      project.signing.bundle !== 'build/' + spec.appName + '.app' ||
      !/^test_\w+$/.test(spec.unit) ||
      !project.testProfile.native.executable.startsWith(project.signing.bundle + '/Contents/MacOS/') ||
      project.testProfile.native.desktop ||
      project.testProfile.browser?.url ||
      ticket.workCopy.path !== workspacePaths(app.dataDir, project.id, ticket.id, project.path).tree
    )
      return;
    return spec;
  } catch {
    return;
  }
}
export function successor(source, edit) {
  requireProof(
    typeof edit.from === 'string' &&
      /^"[a-zA-Z0-9_]{1,96}"$/.test(edit.from) &&
      /^[a-zA-Z0-9_]{16,96}$/.test(edit.marker) &&
      source.split(edit.from).length === 2 &&
      !source.includes(edit.marker)
  );
  return source.replace(edit.from, () => JSON.stringify(edit.marker));
}
export function unitCount(text, unit) {
  const lines = text.split(/\r?\n/);
  const tests = lines.filter(line => line.startsWith(unit + ' (') && line.endsWith(' ... ok'));
  const count = Number(text.match(/^Ran (\d+) tests? in /m)?.[1]);
  requireProof(tests.length === 1 && count > 0 && /^OK$/m.test(text));
  return count;
}
export function validProbe(op, exit, output, denied) {
  const names = denied
    ? new Map([
        [-25293, 'errSecAuthFailed'],
        [-25308, 'errSecInteractionNotAllowed']
      ])
    : new Map([[0, 'errSecSuccess']]);
  return (
    exit === (denied ? 1 : 0) &&
    output?.op === op &&
    names.has(output.osstatus) &&
    names.get(output.osstatus) === output.status
  );
}

async function temporary(work) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-native-proof-')));
  try {
    return await work(temp);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
const env = home => ({
  HOME: home,
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  TMPDIR: home,
  LANG: 'en_US.UTF-8',
  PYTHONDONTWRITEBYTECODE: '1'
});

async function build(app, view, spec, temp, number, index, signal, instrument) {
  const stage = join(temp, 'work-' + index),
    path = join(stage, 'project'),
    outputDirectory = join(stage, 'out'),
    signedDirectory = join(stage, 'signed');
  await mkdir(path, { recursive: true });
  requireProof((await compose(view, [], path)) === spec.tree);
  if (instrument) {
    const file = await confined(path, 'App.swift');
    await writeFile(file, instrument(await readFile(file, 'utf8')));
  }
  if (index) {
    const file = await confined(path, spec.edit.file);
    await writeFile(file, successor(await readFile(file, 'utf8'), spec.edit));
  }
  await mkdir(join(path, 'build'));
  await writeFile(join(path, 'build', 'build-number'), String(number - 1) + '\n', { flag: 'wx' });
  const project = { ...view, path, signing: { ...view.signing, projectPath: path }, permissions: [] };
  const { report, artifacts } = await runVerification({
    project,
    workspace: app.dataDir,
    outputDirectory,
    signedDirectory,
    signal,
    onEvent: () => {}
  });
  requireProof(report.passed && report.checks.every(c => c.passed));
  const signing = report.checks.find(c => c.kind === 'code-signing');
  const smoke = report.checks.find(c => c.kind === 'native-smoke');
  requireProof(signing?.identitySha1 === view.signing.identitySha1 && smoke?.nativeBuild === String(number));
  const proof = await identify(signedDirectory, basename(view.signing.bundle), signal);
  requireProof(proof.identifier === spec.identifier && proof.build === String(number));
  const executable = view.testProfile.native.executable;
  const appPath = join(signedDirectory, basename(view.signing.bundle));
  const binary = await confined(appPath, relative(view.signing.bundle, executable));
  const machine = await readFile(binary);
  requireProof(machine.includes(Buffer.from(spec.edit.marker)) === Boolean(index));
  let count = 0;
  for (const [i, c] of report.checks.entries()) {
    if (c.kind !== 'test' || c.tests?.status !== 'observed') continue;
    const a = artifacts.find(a => a.filename === 'command-' + (i + 1) + '.log');
    if (!a) continue;
    const data = await readFile(await confined(outputDirectory, 'artifacts/' + a.id + '.bin'));
    requireProof(sha(data) === a.sha256);
    if (data.toString().includes(spec.unit + ' (')) count = unitCount(data.toString(), spec.unit);
  }
  requireProof(count > 0);
  return { proof: { ...proof, tests: count, executable: sha(machine), source: report.source.sha256 }, binary, appPath };
}

async function probe(temp, binaries, identifier, signal) {
  const fixture = join(temp, 'test.keychain-db');
  const password = randomBytes(32).toString('hex');
  const options = { cwd: temp, env: env(temp), signal, maxBuffer: 4096, timeout: 20000 };
  const security = op => exec('/usr/bin/security', [op, '-p', password, fixture], options);
  const results = [];
  try {
    await security('create-keychain');
    for (const [i, path] of binaries.entries()) {
      signal.throwIfAborted();
      await security('unlock-keychain');
      const op = i === 0 ? 'write' : 'read';
      const args = ['--keychain-probe', op, '--keychain', fixture, '--service', identifier + '.probe'];
      const policy =
        '(version 1)(allow default)(deny network*)(deny appleevent-send)(deny file-write*)(allow file-write* (subpath ' +
        JSON.stringify(temp) +
        ') (literal "/dev/null"))(deny file-read-data (subpath ' +
        JSON.stringify(homedir()) +
        '))';
      let exit = 0,
        raw;
      try {
        raw = (await exec('/usr/bin/sandbox-exec', ['-p', policy, path, ...args], options)).stdout;
      } catch (error) {
        exit = error.code;
        raw = error.stdout;
      }
      const output = JSON.parse(String(raw));
      requireProof(validProbe(op, exit, output, i === 2));
      results.push({ id: ['signedWrite', 'signedRead', 'adHocRead'][i], exit, code: output.osstatus });
    }
    return results;
  } finally {
    if (lstatSync(fixture, { throwIfNoEntry: false }))
      await exec('/usr/bin/security', ['delete-keychain', fixture], { cwd: temp, env: env(temp), timeout: 15000 });
  }
}

// Only trusted built-in callers supply instrumentation and the consumer.
export async function withNativePair(app, project, ticket, spec, signal, check, instrument, consume) {
  const view = ticketView(project, ticket);
  return temporary(async temp => {
    const first = reserveBuilds(
      app.store,
      project.id,
      nextPairNumber(
        app.store.where('runs', 'projectId', project.id),
        app.store.all('local_settings'),
        project.id,
        spec.build
      ),
      2
    );
    await check();
    const a = await build(app, view, spec, temp, first, 0, signal, instrument);
    await check();
    const b = await build(app, view, spec, temp, first + 1, 1, signal, instrument);
    const builds = [a.proof, b.proof];
    checkPair(builds, first);
    requireProof(
      (instrument ? a.proof.source !== spec.source : a.proof.source === spec.source) &&
        b.proof.source !== a.proof.source &&
        b.proof.source !== spec.source &&
        a.proof.executable !== b.proof.executable
    );
    await check();
    return consume(temp, a, b, builds);
  });
}
export async function checkContinuity(app, project, ticket, spec, signal, check) {
  return withNativePair(app, project, ticket, spec, signal, check, null, async (temp, a, b, builds) => {
    const control = join(temp, 'control.app');
    const { cp } = await import('node:fs/promises');
    await cp(b.appPath, control, { recursive: true });
    const options = { signal, timeout: 20000, cwd: temp };
    await exec('/usr/bin/codesign', ['--force', '--sign', '-', control], options);
    await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', control], options);
    const details = await exec('/usr/bin/codesign', ['-dv', '--verbose=4', control], options);
    requireProof(/^Signature=adhoc$/m.test(details.stderr));
    await check();
    for (const item of [a, b]) requireProof(sha(await readFile(item.binary)) === item.proof.executable);
    const probes = await probe(
      temp,
      [a.binary, b.binary, await confined(control, relative(b.appPath, b.binary))],
      spec.identifier,
      signal
    );
    return { builds, probes, changedCode: true, unit: spec.unit };
  });
}

// Only an explicitly pinned final verification can advance to review.
// Recording an observation by itself never completes a phase.
export function nativeCompletion(project, ticket, spec, pair, attempts) {
  const phase = ticket.phases.at(-1);
  if (
    !spec ||
    spec.finishVerification !== true ||
    !phase ||
    phase.status !== 'pending' ||
    phase.id !== ticket.executionBlocker?.phaseId ||
    ticket.status !== 'ready' ||
    phase.reviewPending ||
    phase.checksPending ||
    ticket.phases.slice(0, -1).some(p => p.status !== 'completed') ||
    !verificationPhase(project, phase, ticket) ||
    !spec.reported ||
    observationKey(pair, ticket) !== spec.reported ||
    pair.runId !== spec.runId ||
    pair.fingerprint !== spec.tree ||
    !reportedPair(pair, ticket).results.every(x => /^(?:worked|passed|no (?:password|keychain) prompt)[.!]?$/i.test(x))
  )
    return;
  const find = id => attempts.find(a => a.id === id && a.status === 'passed')?.evidence;
  const snapshot = find('saved-verification'),
    transition = find('native-keychain-continuity'),
    audit = find('native-credential-audit');
  if (
    !snapshot ||
    snapshot.runId !== spec.runId ||
    snapshot.source !== spec.source ||
    snapshot.targets !== spec.targets ||
    snapshot.build !== spec.build ||
    find('saved-signature')?.build !== spec.build ||
    !transition?.changedCode ||
    transition.unit !== spec.unit ||
    transition.builds?.length !== 2 ||
    transition.builds.some(b => !(b.tests > 0)) ||
    transition.probes?.length !== 3 ||
    transition.probes[0].code !== 0 ||
    transition.probes[1].code !== 0 ||
    ![-25293, -25308].includes(transition.probes[2].code) ||
    audit?.counts?.length !== 3 ||
    audit.counts.some(
      c => !c.files || c.candidates !== 0 || c.readErrors !== 0 || c.missing !== 0 || c.symlinksSkipped !== 0
    )
  )
    return;
  const { builds, probes } = transition;
  return [
    `Signed comparison from Build ${spec.build} with a compiled code change in the second test copy.`,
    ...builds.map(b => `Build ${b.build} · cdhash ${b.cdhash} · ${b.tests} tests passed including ${spec.unit}.`),
    ...probes.map(p => `${p.id} · status ${p.code} · exit ${p.exit}`),
    ...audit.counts.map(c => `${c.location} · ${c.files} files · 0 candidates, errors or skips`),
    `Owner reported success on Builds ${pair.builds.map(b => b.build).join(' and ')}. Peyton did not observe the live permission dialog.`
  ].join('\n');
}

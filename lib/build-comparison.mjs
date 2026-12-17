import { reserveBuilds } from './build-sequence.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { activeSigning, systemTool } from './code-signing.mjs';
import { compose } from './integration.mjs';
import { bundleIdentity } from './live-confirmation.mjs';
import { ticketView } from './ticket-folder.mjs';
import { workspacePaths } from './ticket-workspace.mjs';
import { currentVerification, runVerification } from './verification.mjs';
import { fail, now } from './store.mjs';
import { needsBuildPair } from '../public/blocker-guidance.js';

const key = ticket => 'comparison:' + ticket.id;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const binding = (project, ticket) =>
  digest([
    project.id,
    project.path,
    project.signing,
    project.testProfile,
    ticket.id,
    ticket.revision,
    ticket.workCopy?.path
  ]);
const saved = (store, ticket) => store.all('local_settings').find(r => r.id === key(ticket));
const changed = () => fail('The checked source, signing approval or build changed. Prepare both builds again.', 409);

// A report is an observation, never a pass or an approval. Older versions
// prefilled a labelled line for each app but saved only an ordinary note.
export function pairResponses(builds, value) {
  if (typeof value !== 'string') return null;
  const lines = value
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (builds.length !== 2 || lines.length !== 2) return null;
  const responses = builds.map(({ label }, index) => {
    const prefix = label + ' —';
    return lines[index].startsWith(prefix) ? lines[index].slice(prefix.length).trim() : '';
  });
  return responses.every(answer => /[\p{L}\p{N}]/u.test(answer)) ? responses : null;
}
export function reportedPair(record, ticket) {
  if (
    !record ||
    record.ticketId !== ticket.id ||
    record.projectId !== ticket.projectId ||
    record.revision !== ticket.revision
  )
    return;
  const replaced = new Set((ticket.notes ?? []).map(n => n.supersedes));
  const decisions = new Set((ticket.changeLog ?? []).filter(c => c.kind === 'decision').map(c => c.noteId));
  const notes = (ticket.notes ?? []).filter(
    n =>
      !replaced.has(n.id) &&
      !n.source &&
      Date.parse(n.createdAt) >= Date.parse(record.at) &&
      (n.comparisonId ? n.comparisonId === record.pairId : decisions.has(n.id))
  );
  for (const note of notes.reverse()) {
    const results = pairResponses(record.builds, note.text);
    if (results) return { noteId: note.id, at: note.createdAt, results };
  }
}
export function comparisonView(settings, project, ticket) {
  const record = settings.find(r => r.id === key(ticket));
  if (!record || !project || record.binding !== binding(project, ticket) || !activeSigning(project)) return;
  return {
    id: record.pairId,
    observation: reportedPair(record, ticket),
    builds: record.builds.map(({ label, build }) => ({ label, build }))
  };
}
export function nextPairNumber(runs, settings, projectId, current) {
  const numbers = [
    current,
    ...runs
      .filter(r => r.projectId === projectId && r.type === 'verification')
      .flatMap(r =>
        (r.report?.checks ?? []).filter(c => c.kind === 'native-smoke' && c.passed).map(c => c.nativeBuild)
      ),
    ...settings
      .filter(r => r.projectId === projectId && r.id.startsWith('authenticated-pair:'))
      .flatMap(r => r.builds.map(b => b.build)),
    ...settings
      .filter(r => r.projectId === projectId && r.id.startsWith('comparison:'))
      .flatMap(r => r.builds.map(b => b.build)),
    ...settings
      .filter(r => r.projectId === projectId && r.id.startsWith('recovery-evidence:'))
      .flatMap(
        r =>
          r.receipt?.attempts?.find(a => a.id === 'native-keychain-continuity')?.evidence?.builds?.map(b => b.build) ??
          []
      )
  ];
  const highest = numbers.reduce((highest, n) => (/^\d{1,9}$/.test(n) ? Math.max(highest, Number(n)) : highest), 0);
  if (!highest || highest > 999999997)
    throw fail('The native profile needs an incrementing numeric build number.', 409);
  return highest + 1;
}

async function source(app, project, ticket) {
  const signing = activeSigning(project),
    profile = project.testProfile;
  if (
    !needsBuildPair(ticket.acceptance) ||
    ticket.status !== 'ready' ||
    ticket.deletedAt ||
    !(
      ticket.executionBlocker?.owner === 'peyton' ||
      (ticket.recoveryReceipt?.revision === ticket.revision &&
        ticket.recoveryReceipt.phaseId === ticket.phases.find(p => p.status !== 'completed')?.id)
    ) ||
    project.isolation !== 'ticket' ||
    ticket.workCopy?.status !== 'active' ||
    ticket.workCopy.folder !== project.path ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    !signing ||
    !profile?.enabled ||
    !profile.native?.executable?.startsWith(signing.bundle + '/Contents/MacOS/') ||
    profile.browser?.url ||
    profile.native.desktop ||
    !profile.commands?.some(c => c.kind === 'build') ||
    (profile.ticketIds?.length && !profile.ticketIds.includes(ticket.id)) ||
    !profile.sources?.length ||
    !profile.targets?.includes(profile.native.executable) ||
    !profile.targets.includes(signing.bundle + '/Contents/Info.plist')
  )
    throw fail(
      'This comparison needs an isolated ticket, approved signing and a local native build profile with executable and Info.plist targets.',
      409
    );
  const view = ticketView(project, ticket);
  if (
    view.path !== workspacePaths(app.dataDir, project.id, ticket.id, project.path).tree ||
    (await realpath(view.path)) !== view.path ||
    (await app.projectPath(project.path)) !== project.path
  )
    throw changed();
  const run = await currentVerification(
    view,
    ticket,
    ticket.phases.find(p => p.status !== 'completed'),
    app.store.where('runs', 'ticketId', ticket.id)
  );
  const signed = run?.report.checks.find(c => c.kind === 'code-signing' && c.passed);
  const smoke = run?.report.checks.find(c => c.kind === 'native-smoke' && c.passed);
  if (
    run?.provider !== 'local' ||
    !signed ||
    signed.identitySha1 !== signing.identitySha1 ||
    signed.bundle !== signing.bundle ||
    !/^\d{1,9}$/.test(smoke?.nativeBuild)
  )
    throw fail(
      'Peyton needs a current passing signed verification for this revision. Run automated verification first.',
      409
    );
  return {
    view,
    signing,
    runId: run.id,
    number: smoke.nativeBuild,
    sourceHash: run.report.source.sha256,
    fingerprint: await compose(view, [])
  };
}

export async function identify(folder, name, signal) {
  const path = join(folder, name);
  if ((await realpath(path)) !== path) throw changed();
  const artifact = bundleIdentity({ path: folder }, name);
  const verified = await systemTool('/usr/bin/codesign', ['--verify', '--strict', '--deep', path], { signal });
  const details = await systemTool('/usr/bin/codesign', ['-dv', '--verbose=4', path], { signal });
  const cdhash = details.output.match(/^CDHash=([a-f0-9]{40,64})$/im)?.[1];
  const identifier = details.output.match(/^Identifier=(.+)$/m)?.[1];
  if (verified.code !== 0 || details.code !== 0 || !cdhash || !identifier) throw changed();
  const { build, label, version, sha256 } = artifact;
  return { build, label, version, sha256, cdhash, identifier };
}
export function checkPair(builds, first) {
  const [a, b] = builds;
  if (
    builds.length !== 2 ||
    a.build !== String(first) ||
    b.build !== String(first + 1) ||
    a.identifier !== b.identifier ||
    a.version !== b.version ||
    !a.cdhash ||
    !b.cdhash ||
    a.cdhash === b.cdhash ||
    a.sha256 === b.sha256
  )
    throw fail(
      'The build command did not produce two distinct consecutive signed versions of the same app. The earlier copies are unchanged.',
      409
    );
}
async function comparisonRoot(app) {
  const dir = join(await realpath(app.dataDir), 'comparison-builds');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await realpath(dir)) !== dir) throw changed();
  return dir;
}
async function inspectSaved(app, project, ticket, receipt, snapshot, signal) {
  if (
    !receipt ||
    !/^[a-f0-9-]{36}$/.test(receipt.pairId) ||
    receipt.binding !== binding(project, ticket) ||
    receipt.runId !== snapshot.runId ||
    receipt.fingerprint !== snapshot.fingerprint
  )
    throw changed();
  const root = join(await comparisonRoot(app), receipt.pairId);
  const paths = [];
  for (const [index, entry] of receipt.builds.entries()) {
    const folder = join(root, String(index + 1)),
      name = basename(snapshot.signing.bundle);
    if (digest(await identify(folder, name, signal)) !== digest(entry)) throw changed();
    paths.push(join(folder, name));
  }
  checkPair(receipt.builds, Number(receipt.builds[0].build));
  return paths;
}
export async function revealComparison(app, project, ticket, pairId, index) {
  const receipt = saved(app.store, ticket);
  if (receipt?.pairId !== pairId || ![0, 1].includes(index)) throw changed();
  const paths = await inspectSaved(
    app,
    project,
    ticket,
    receipt,
    await source(app, project, ticket),
    AbortSignal.timeout(30000)
  );
  await promisify(execFile)('/usr/bin/open', ['-R', paths[index]], { timeout: 10000 });
  return { revealed: true };
}

export async function prepareComparison(
  app,
  project,
  ticket,
  { signal = AbortSignal.timeout(600000), guard = () => {}, reuse = false } = {}
) {
  const { store } = app;
  const check = () => {
    signal.throwIfAborted();
    guard();
    if (
      app.closing ||
      app.queue.preferences().paused ||
      store.get('tickets', ticket.id).updatedAt !== ticket.updatedAt ||
      store.get('projects', project.id).updatedAt !== project.updatedAt
    )
      throw changed();
  };
  check();
  const snapshot = await source(app, project, ticket);
  const { view, signing, fingerprint, runId } = snapshot;
  const prior = saved(store, ticket);
  if (reuse && prior) {
    try {
      await inspectSaved(app, project, ticket, prior, snapshot, signal);
      check();
      return prior;
    } catch {
      check();
    }
  }
  const first = reserveBuilds(
    store,
    project.id,
    nextPairNumber(
      store.where('runs', 'projectId', project.id),
      store.all('local_settings'),
      project.id,
      snapshot.number
    ),
    2
  );
  const pairId = randomUUID();
  const root = join(await comparisonRoot(app), pairId);
  await mkdir(root, { mode: 0o700 });
  let committed = false;
  try {
    const builds = [];
    for (const index of [0, 1]) {
      check();
      const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-comparison-')));
      try {
        const path = join(temp, 'source'),
          signedDirectory = join(root, String(index + 1));
        await mkdir(path);
        if ((await compose(view, [], path)) !== fingerprint) throw changed();
        // Seed the local build counter only. Never change app source, a plist or a retained app.
        await mkdir(join(path, 'build'));
        await writeFile(join(path, 'build', 'build-number'), String(first + index - 1) + '\n', { flag: 'wx' });
        check();
        const { report } = await runVerification({
          project: { ...view, path, signing: { ...signing, projectPath: path }, permissions: [] },
          signedDirectory,
          workspace: app.dataDir,
          outputDirectory: join(temp, 'results'),
          signal,
          onEvent: () => {}
        });
        check();
        const failed = report.checks.find(c => !c.passed);
        if (!report.passed || failed)
          throw fail(
            'Comparison build ' +
              (index + 1) +
              ' stopped at ' +
              (failed?.name ?? 'verification') +
              '. ' +
              (failed?.error ?? 'Check local build settings.'),
            409
          );
        const proof = report.checks.find(c => c.kind === 'code-signing' && c.passed);
        const smoke = report.checks.find(c => c.kind === 'native-smoke' && c.passed);
        const entry = await identify(signedDirectory, basename(signing.bundle), signal);
        if (
          proof?.identitySha1 !== signing.identitySha1 ||
          proof.bundle !== signing.bundle ||
          smoke?.nativeBuild !== entry.build ||
          report.source?.sha256 !== snapshot.sourceHash ||
          (await compose(view, [])) !== fingerprint
        )
          throw changed();
        builds.push(entry);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }
    checkPair(builds, first);
    const receipt = {
      id: key(ticket),
      ticketId: ticket.id,
      projectId: project.id,
      revision: ticket.revision,
      pairId,
      builds,
      fingerprint,
      runId,
      binding: binding(project, ticket),
      at: now()
    };
    await inspectSaved(app, project, ticket, receipt, await source(app, project, ticket), signal);
    check();
    store.put('local_settings', receipt);
    committed = true;
    return receipt;
  } finally {
    if (!committed) await rm(root, { recursive: true, force: true });
  }
}

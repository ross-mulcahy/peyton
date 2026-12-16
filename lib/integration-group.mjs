import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compose, eligible } from './integration.mjs';
import { workspaceChanges, workspacePaths } from './ticket-workspace.mjs';
import { confined, runVerification } from './verification.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { fail, now } from './store.mjs';
import { localCheckFailure } from './failure-scope.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { screenshotPNG } from './ticket-images.mjs';
const hash = data => createHash('sha256').update(data).digest('hex');

// Close the selection over prerequisites. A pending dependency outside the
// selection, a cycle or an owner gate cannot be silently pulled into a build.
export function compatibleReviews(project, selection, all) {
  if (project.integration !== true || project.isolation !== 'ticket') return [];
  const candidates = selection.filter(
    t =>
      t.projectId === project.id &&
      t.workspace === project.workspace &&
      !t.deletedAt &&
      t.status === 'review' &&
      eligible(project, t) &&
      t.phases?.length &&
      t.phases.every(p => p.status === 'completed') &&
      !t.executionBlocker &&
      !t.liveConfirmation &&
      !t.loopGuard &&
      !t.appConnector &&
      !reviewUnresolved(t) &&
      !t.questions?.some(q => !q.answer)
  );
  const satisfied = new Set(
    all.filter(t => t.projectId === project.id && !t.deletedAt && t.status === 'done').map(t => t.id)
  );
  const ordered = [];
  for (let added = true; added && ordered.length < 20;) {
    added = false;
    for (const t of candidates) {
      if (satisfied.has(t.id) || (t.dependencies ?? []).some(id => !satisfied.has(id))) continue;
      satisfied.add(t.id);
      ordered.push(t);
      added = true;
      if (ordered.length === 20) break;
    }
  }
  return ordered;
}

async function inputsFor(app, project, tickets) {
  if (!project.path || project.testProfile?.browser?.url || (await app.projectPath(project.path)) !== project.path)
    throw fail('Use a local project profile for the combined build.', 409);
  const inputs = [];
  for (const ticket of tickets) {
    const ids = { projectId: project.id, ticketId: ticket.id, dataDir: app.dataDir, folder: project.path };
    const { tree } = workspacePaths(app.dataDir, project.id, ticket.id, project.path);
    if (ticket.workCopy.folder !== project.path || ticket.workCopy.path !== tree || (await realpath(tree)) !== tree)
      throw fail('The ticket copy changed. Review the selected tickets.', 409);
    inputs.push({ ticket, tree, changes: await workspaceChanges(ids) });
  }
  return inputs;
}
// A read-only warning for explicitly scoped missions, even when unfinished
// tickets cannot be dispatched or the project has no approved build gate.
export async function inspectOverlap(app, project, selection) {
  if (
    project.autonomy !== 'L4' ||
    project.isolation !== 'ticket' ||
    !Array.isArray(selection) ||
    selection.length < 2 ||
    selection.length > 20
  )
    return null;
  const tickets = selection
    .map(i => app.store.get('tickets', i?.ticketId))
    .filter(
      t =>
        t.projectId === project.id &&
        t.workspace === project.workspace &&
        t.workCopy?.status === 'active' &&
        !t.deletedAt
    );
  if (tickets.length < 2) return null;
  try {
    const entries = await inputsFor(app, project, tickets);
    const owners = new Map();
    for (const entry of entries)
      for (const { path } of entry.changes) {
        if (isSensitivePath(path)) continue;
        if (!owners.has(path)) owners.set(path, []);
        owners.get(path).push(entry.ticket.id);
      }
    const shared = [...owners].filter(([, ids]) => ids.length > 1);
    return {
      count: shared.length,
      files: shared.slice(0, 30).map(([path, ticketIds]) => ({ path, ticketIds })),
      at: now()
    };
  } catch {
    return { unavailable: true, at: now() };
  }
}
const versions = tickets => tickets.map(t => [t.id, t.revision, t.updatedAt]);
export function currentGroup(receipt, project, all) {
  if (!project || receipt.projectUpdatedAt !== project.updatedAt) return false;
  const selected = receipt.ticketIds.map(id => all.find(t => t.id === id)).filter(Boolean);
  return JSON.stringify(versions(compatibleReviews(project, selected, all))) === JSON.stringify(receipt.versions);
}
async function recheck(app, receipt) {
  const p = app.store.get('projects', receipt.projectId),
    all = app.store.all('tickets');
  if (
    !currentGroup(receipt, p, all) ||
    (await compose(
      p,
      await inputsFor(
        app,
        p,
        receipt.ticketIds.map(id => app.store.get('tickets', id))
      )
    )) !== receipt.fingerprint
  )
    throw fail('Combined inputs changed. Check the group again.', 409);
}
export async function groupPreview(app, projectId, fingerprint) {
  const receipt = app.store.get('local_settings', 'combined:' + projectId);
  if (
    !receipt.passed ||
    !receipt.preview ||
    receipt.fingerprint !== fingerprint ||
    !/^[a-f0-9]{64}$/.test(receipt.preview)
  )
    throw fail('Preview unavailable.', 404);
  await recheck(app, receipt);
  const data = await readFile(
    await confined(await realpath(app.dataDir), 'integration-previews/' + receipt.preview + '.png')
  );
  if (hash(data) !== receipt.preview) throw fail('Preview changed.', 409);
  return screenshotPNG(data).bytes;
}
export async function checkGroup(app, project, tickets, signal = AbortSignal.timeout(300000)) {
  if (
    tickets.length < 2 ||
    tickets.length > 20 ||
    JSON.stringify(versions(compatibleReviews(project, tickets, app.store.all('tickets')))) !==
      JSON.stringify(versions(tickets))
  )
    throw fail('Choose 2–20 completed, compatible copies.', 409);
  const receipt = {
    id: 'combined:' + project.id,
    projectId: project.id,
    projectUpdatedAt: project.updatedAt,
    at: now(),
    ticketIds: tickets.map(t => t.id),
    versions: versions(tickets),
    fingerprint: '',
    passed: false,
    message: '',
    preview: '',
    checks: [],
    inputs: [],
    probes: []
  };
  const temp = await mkdtemp(join(tmpdir(), 'peyton-group-'));
  let count = 0;
  try {
    const inputs = await inputsFor(app, project, tickets);
    receipt.inputs = inputs.map(i => ({ ticketId: i.ticket.id, sha256: hash(JSON.stringify(i.changes)) }));
    const run = async subset => {
      if (app.closing || app.queue.preferences().paused || signal.aborted) throw fail('Combined check stopped.', 409);
      const dir = join(temp, String(++count)),
        root = join(dir, 'candidate'),
        outputDirectory = join(dir, 'results');
      await mkdir(root, { recursive: true });
      const fingerprint = await compose(project, subset, root);
      if (subset === inputs) receipt.fingerprint = fingerprint;
      const result = await runVerification({
        ...app.verificationOptions,
        project: { ...project, path: root, signing: null },
        workspace: app.dataDir,
        outputDirectory,
        onEvent: () => {},
        signal
      });
      if (signal.aborted || app.closing || app.queue.preferences().paused) throw fail('Combined check stopped.', 409);
      return { ...result, outputDirectory };
    };
    const { report, artifacts, outputDirectory } = await run(inputs);
    receipt.checks = report.checks.map(c => ({ name: c.name, passed: c.passed, kind: c.kind }));
    if (!report.passed || !report.checks.length) {
      // Probe dependency-closed halves for a local test failure only. A passing
      // subset can never promote the failed group or trigger a speculative edit.
      const failed = report.checks.find(c => !c.passed);
      receipt.message = 'Combined check failed · ' + (failed?.name ?? 'checks incomplete');
      if (failed?.kind === 'test' && failed.exitCode === 1 && localCheckFailure(report)) {
        const mid = Math.ceil(inputs.length / 2);
        for (const half of [inputs.slice(0, mid), inputs.slice(mid)]) {
          const members = half.map(i => i.ticket);
          if (compatibleReviews(project, members, app.store.all('tickets')).length !== members.length) continue;
          const probe = await run(half);
          receipt.probes.push({ ticketIds: members.map(t => t.id), passed: probe.report.passed });
        }
        if (receipt.probes.length === 2 && receipt.probes.every(p => p.passed))
          receipt.message += ' · both halves passed separately';
      }
    } else {
      const shot = artifacts.find(a => a.media === 'image' && a.filename.endsWith('.png'));
      if (shot) {
        const bytes = await readFile(join(outputDirectory, 'artifacts', shot.id + '.bin'));
        if (hash(bytes) !== shot.sha256) throw fail('Combined preview changed.', 409);
        screenshotPNG(bytes);
        const dir = join(app.dataDir, 'integration-previews');
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if ((await realpath(dir)) !== join(await realpath(app.dataDir), 'integration-previews'))
          throw fail('Invalid preview location.', 409);
        await writeFile(join(dir, shot.sha256 + '.png'), bytes, { mode: 0o600, flag: 'wx' }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
        receipt.preview = shot.sha256;
      }
      receipt.message = 'Combined checks passed · ' + tickets.length + ' tickets';
    }
    await recheck(app, receipt);
    receipt.passed = Boolean(report.passed && report.checks.length);
  } catch (error) {
    receipt.message = error.status ? error.message : 'Could not prepare or verify the combined build.';
    receipt.preview = '';
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return app.store.put('local_settings', receipt);
}

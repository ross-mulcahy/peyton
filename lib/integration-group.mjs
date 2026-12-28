import { prerequisites } from './planning.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { bundleHash } from './desktop-recordings.mjs';
import { assertCandidate, retainCandidate } from './verified-candidate.mjs';
import { inspectQuality, qualityRequired, saveQuality } from './quality.mjs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadDraft, replayDraft } from './conflict-draft.mjs';
import { compose, eligible } from './integration.mjs';
import { scanFolder, workspaceChanges, workspacePaths } from './ticket-workspace.mjs';
import { confined, runVerification, sameCandidateFiles } from './verification.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { fail, now } from './store.mjs';
import { localCheckFailure } from './failure-scope.mjs';
import { acceptedRoots, compareSelection, verifySemanticFiles } from './conflict-resolution.mjs';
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
      (!t.appConnector || (t.appConnector.status === 'passed' && t.workCopy.reviewBase && t.verified?.evidenceKey)) &&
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
      if (satisfied.has(t.id) || prerequisites(t).some(id => !satisfied.has(id))) continue;
      satisfied.add(t.id);
      ordered.push(t);
      added = true;
      if (ordered.length === 20) break;
    }
  }
  return ordered;
}

export async function inputsFor(app, project, tickets) {
  if (!project.path || project.testProfile?.browser?.url || (await app.projectPath(project.path)) !== project.path)
    throw fail('Use a local project profile for the combined build.', 409);
  const inputs = [];
  for (const ticket of tickets) {
    const ids = { projectId: project.id, ticketId: ticket.id, dataDir: app.dataDir, folder: project.path };
    const { tree } = workspacePaths(app.dataDir, project.id, ticket.id, project.path);
    if (ticket.workCopy.folder !== project.path || ticket.workCopy.path !== tree || (await realpath(tree)) !== tree)
      throw fail('The ticket copy changed. Review the selected tickets.', 409);
    if (ticket.workCopy.reviewBase && ticket.status === 'review' && ticket.verified?.evidenceKey) {
      const { assertAdopted } = await import('./evidence-reconciliation.mjs');
      await assertAdopted(app, project, ticket);
    }
    inputs.push({ ticket, tree, changes: await workspaceChanges(ids, true) });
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
    const files = await scanFolder(project.path);
    const roots = acceptedRoots(app, project);
    const report = await compareSelection(project, entries, files, roots, app.store.all('tickets'));
    // Held copies can still be edited externally while the comparison runs.
    const latest = await inputsFor(app, project, tickets);
    if (
      entries.some((entry, i) => JSON.stringify(entry.changes) !== JSON.stringify(latest[i].changes)) ||
      JSON.stringify(files) !== JSON.stringify(await scanFolder(project.path))
    )
      return { unavailable: true, at: now() };
    return { ...report, at: now() };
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
export async function recheck(app, receipt, signal = undefined, destination = '') {
  const p = app.store.get('projects', receipt.projectId),
    all = app.store.all('tickets');
  const draft = receipt.draft ? replayDraft(await loadDraft(app.dataDir, receipt.draft)) : null;
  if (receipt.candidate)
    await assertCandidate(
      app,
      p,
      receipt.ticketIds.map(id => app.store.get('tickets', id))
    );
  if (
    !currentGroup(receipt, p, all) ||
    (await compose(
      p,
      await inputsFor(
        app,
        p,
        receipt.ticketIds.map(id => app.store.get('tickets', id))
      ),
      destination,
      {
        sequential: receipt.candidate,
        roots: acceptedRoots(app, p),
        signal,
        repair: draft?.repair,
        dependencies: draft?.dependencies
      }
    )) !== receipt.fingerprint ||
    (draft && !draft.complete())
  )
    throw fail('Combined inputs changed. Check the group again.', 409);
}
// Materialize only the verified prerequisite closure. A stale receipt cannot
// silently pull a different ticket into the dependent's working copy.
export async function checkedPrerequisites(app, project, open, tickets, destination) {
  const { verifiedForDependents } = await import('./autonomy.mjs');
  const required = new Map(open.map(t => [t.id, t]));
  for (const t of required.values()) {
    for (const id of prerequisites(t)) {
      const dep = tickets.find(other => other.id === id);
      if (dep && dep.status !== 'done') required.set(id, dep);
    }
  }
  const members = compatibleReviews(project, [...required.values()], tickets);
  if (members.length !== required.size || !members.every(verifiedForDependents) || app.queue.preferences().paused)
    throw fail('All prerequisite copies need current checks and independent review before a combined build.', 409);
  const mission = app.autopilot?.status(project.id);
  const remaining =
    mission?.status === 'running'
      ? Date.parse(mission.startedAt) + mission.limits.maxMinutes * 60000 - Date.now()
      : 300000;
  if (remaining <= 0) throw fail('The mission deadline has passed.', 409);
  const signal = AbortSignal.timeout(Math.min(remaining, 300000));
  const key = 'combined:' + project.id;
  const latest = app.store.all('local_settings');
  let receipt =
    latest.find(r => r.id === key + ':' + members.at(-1).id && r.passed && sameSelection(r, members)) ??
    latest.find(r => r.id === key);
  if (!receipt?.passed || !currentGroup(receipt, project, tickets) || !sameSelection(receipt, members)) {
    receipt = await checkGroup(app, project, members, signal);
  }
  if (!receipt.passed || signal.aborted || app.closing)
    throw fail('Prerequisites did not pass combined checks. Review the integration result.', 409);
  await recheck(app, receipt, signal, destination);
  if (signal.aborted || app.queue.preferences().paused || app.closing) throw fail('Combined check stopped.', 409);
  return receipt.fingerprint;
}
const sameSelection = (receipt, members) =>
  JSON.stringify(receipt.ticketIds) === JSON.stringify(members.map(t => t.id));

export async function groupPreview(app, projectId, fingerprint) {
  const receipt = app.store
    .all('local_settings')
    .find(r => r.id.startsWith('combined:') && r.projectId === projectId && r.fingerprint === fingerprint && r.passed);
  if (
    !receipt?.passed ||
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
export async function candidateBundle(app, projectId, key) {
  const receipt = app.store
    .all('local_settings')
    .find(
      r =>
        (r.id.startsWith('combined:') || r.id.startsWith('working-copy:')) &&
        r.projectId === projectId &&
        (r.bundle?.key === key ||
          (r.id.startsWith('working-copy:') && r.preparation?.status === 'passed' && r.preparation.bundle?.key === key))
    );
  const signed = receipt?.preparation?.status === 'passed' && receipt.preparation.bundle?.key === key;
  const bundle = signed ? receipt.preparation.bundle : receipt?.bundle;
  if (!receipt?.candidate || !receipt.passed || !bundle || bundle.key !== key || !/^[-a-f0-9]{36}$/.test(key))
    throw fail('This candidate is unavailable.', 409);
  if (receipt.adopted) {
    const { assertAdopted } = await import('./evidence-reconciliation.mjs');
    await assertAdopted(app, app.store.get('projects', projectId), app.store.get('tickets', receipt.plan.ticketId));
  } else if (receipt.id.startsWith('working-copy:')) {
    const { validateCopy } = await import('./working-reconciliation.mjs');
    await validateCopy(app, receipt);
  } else await recheck(app, receipt);
  const data = await realpath(app.dataDir);
  const dir = await confined(data, 'integration-builds/' + key);
  const target = await confined(dir, bundle.name);
  if ((await bundleHash(target)) !== bundle.sha256) throw fail('Candidate bundle changed. Check again.', 409);
  if (signed) {
    const { copyRoute } = await import('./working-reconciliation.mjs');
    const { checkSignedIdentity, signingPlan } = await import('./signed-candidate.mjs');
    const p = app.store.get('projects', projectId),
      t = app.store.get('tickets', receipt.plan.ticketId);
    const plan = signingPlan(p, t, receipt, receipt.verification?.route);
    const prep = receipt.preparation;
    if (
      !plan ||
      prep.key !== plan.key ||
      prep.sha !== receipt.checkpoint.sha ||
      prep.source !== receipt.source ||
      (!receipt.adopted && !copyRoute(app.store, p, t, receipt)?.prepared) ||
      bundle.name !== receipt.bundle.name ||
      key === receipt.bundle.key
    )
      throw fail('This signed candidate is out of date.', 409);
    await candidateBundle(app, projectId, receipt.bundle.key);
    const identity = await checkSignedIdentity(app, p, target, bundle.build, plan, AbortSignal.timeout(15000));
    if (
      identity.sha256 !== prep.appHash ||
      (await bundleHash(target)) !== bundle.sha256 ||
      JSON.stringify(app.store.get('projects', projectId)) !== JSON.stringify(p) ||
      JSON.stringify(app.store.get('local_settings', receipt.id)) !== JSON.stringify(receipt)
    )
      throw fail('The signed candidate changed. Check again.', 409);
  }
  return target;
}
export async function revealCandidate(app, projectId, key) {
  const path = await candidateBundle(app, projectId, key);
  await promisify(execFile)('/usr/bin/open', ['-R', path], { timeout: 10000 });
  return { revealed: true };
}

export async function checkGroup(
  app,
  project,
  tickets,
  signal = AbortSignal.timeout(300000),
  proposal = undefined,
  candidate = false
) {
  if (
    tickets.length < 2 ||
    tickets.length > 20 ||
    JSON.stringify(versions(compatibleReviews(project, tickets, app.store.all('tickets')))) !==
      JSON.stringify(versions(tickets))
  )
    throw fail('Choose 2–20 completed, compatible copies.', 409);
  const receipt = {
    id: 'combined:' + project.id + (candidate ? ':' + tickets.at(-1).id : ''),
    candidate,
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
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-group-')));
  let count = 0;
  try {
    const inputs = await inputsFor(app, project, tickets);
    if (candidate) await assertCandidate(app, project, tickets);
    const saved = !candidate && proposal?.status === 'draft' ? await loadDraft(app.dataDir, proposal.draft) : null;
    const draft = saved ? replayDraft(saved) : null;
    if (draft) receipt.draft = proposal.draft;
    receipt.inputs = inputs.map(i => ({ ticketId: i.ticket.id, sha256: hash(JSON.stringify(i.changes)) }));
    const run = async subset => {
      if (app.closing || app.queue.preferences().paused || signal.aborted) throw fail('Combined check stopped.', 409);
      const dir = join(temp, String(++count)),
        root = join(dir, 'candidate'),
        outputDirectory = join(dir, 'results');
      await mkdir(root, { recursive: true });
      let semanticFiles = [];
      const fingerprint = await compose(project, subset, root, {
        sequential: candidate,
        roots: acceptedRoots(app, project),
        signal,
        repair: subset === inputs ? draft?.repair : undefined,
        dependencies: subset === inputs ? draft?.dependencies : undefined,
        onResolution: report => {
          if (subset === inputs) receipt.resolution = report;
          semanticFiles = report.files.filter(f => f.semantic);
        }
      });
      if (subset === inputs && draft && (!draft.complete() || fingerprint !== proposal.fingerprint))
        throw fail('Draft inputs changed. Compare the selected copies again.', 409);
      if (subset === inputs) receipt.fingerprint = fingerprint;
      const source = subset === inputs ? await app.sourceControl?.candidate(project, root) : null;
      if (candidate) {
        if (!source) throw fail('Candidate source could not be verified.', 409);
        await recheck(app, receipt, signal);
      }
      const result = await runVerification({
        ...app.verificationOptions,
        project: { ...project, path: root, signing: null },
        workspace: app.dataDir,
        outputDirectory,
        onEvent: () => {},
        signal
      });
      if (
        !candidate &&
        subset === inputs &&
        !draft &&
        result.report.passed &&
        app.autopilot?.status(project.id)?.buildInbox
      ) {
        const { checkBuildInbox } = await import('./build-inbox.mjs');
        await checkBuildInbox(app, root, project, tickets, result.report, signal);
      }
      if (signal.aborted || app.closing || app.queue.preferences().paused) throw fail('Combined check stopped.', 409);
      if (subset === inputs && saved?.tests?.length) await verifySemanticFiles(root, saved.tests);
      if (result.report.passed && semanticFiles.length) {
        // Check the bytes that actually survived the build and require
        // evidence of executed tests, including during subset diagnostics.
        await verifySemanticFiles(root, semanticFiles);
        if (!result.report.checks.some(c => c.kind === 'test' && c.passed && c.tests?.status === 'observed'))
          throw fail('Semantic merge needs a passing test command with evidence that tests ran.', 409);
      }
      const quality =
        subset === inputs && result.report.passed && qualityRequired(app.store, project, tickets)
          ? await inspectQuality(app, project, root, outputDirectory, fingerprint, result.report, signal, tickets)
          : null;
      return { ...result, root, outputDirectory, source, quality };
    };
    const { report, artifacts, root, outputDirectory, source, quality } = await run(inputs);
    receipt.checks = report.checks.map(c => ({ name: c.name, passed: c.passed, kind: c.kind, tests: c.tests }));
    if (!report.passed || !report.checks.length) {
      // Probe dependency-closed halves for a local test failure only. A passing
      // subset can never promote the failed group or trigger a speculative edit.
      const failed = report.checks.find(c => !c.passed);
      receipt.message =
        'Combined check failed · ' +
        (failed?.name ?? 'checks incomplete') +
        (failed?.error === 'Source files changed during verification' ? ' · ' + failed.error : '');
      if (!candidate && !draft && failed?.kind === 'test' && failed.exitCode === 1 && localCheckFailure(report)) {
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
    await recheck(app, receipt, signal);
    if (signal.aborted || app.closing || app.queue.preferences().paused) throw fail('Combined check stopped.', 409);
    if (quality) saveQuality(app, project, quality, tickets);
    const passed = Boolean(report.passed && report.checks.length);
    if (candidate && passed) {
      const current = async () => {
        if (
          signal.aborted ||
          app.closing ||
          app.queue.preferences().paused ||
          !source ||
          source.hash !== report.managedSource ||
          !(await sameCandidateFiles({ ...project, path: root }, report))
        )
          throw fail('Candidate files changed. Check again.', 409);
      };
      await current();
      const bundle = await retainCandidate(app.dataDir, root, project, report);
      await current();
      await recheck(app, receipt, signal);
      if (quality)
        receipt.checks.push({
          name: 'Independent regression checks',
          kind: 'independent-qa',
          passed: true,
          tests: { count: quality.rows.filter(row => row.status === 'passed').length }
        });
      if (bundle) receipt.bundle = bundle;
      receipt.message =
        'Verified candidate' +
        (bundle ? ' · Build ' + bundle.build : '') +
        ' · ' +
        tickets.length +
        ' tickets. Ready for review. Stable source unchanged.';
    }
    if (!candidate) await app.sourceControl?.integration(project, tickets, source, passed);
    receipt.passed = passed;
  } catch (error) {
    receipt.message = error.status ? error.message : 'Could not prepare or verify the combined build.';
    receipt.preview = '';
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  signal.throwIfAborted();
  return app.store.put('local_settings', receipt);
}

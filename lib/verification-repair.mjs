// An unresolved *product* check can supply a bounded correction. Never turn
// a missing login, consent, interrupted probe or ordinary test outage into code.
import { editable, repairFocus } from './repair-focus.mjs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fail, id, now } from './store.mjs';
import { capabilities, workerProviders } from './providers.mjs';
import { buildPrompt, validateResult } from './workers.mjs';
import { selectedSkills, skillPolicyVersion } from './worker-skills.mjs';
import { turnAllowance, runTokens } from './mission-budget.mjs';
import { runUsage } from './ai-usage.mjs';
import { reviewSettings } from './code-review.mjs';
import { assessTestChanges, isTestFile } from './test-integrity.mjs';
import { sameCandidateFiles } from './verification.mjs';
import { retainCandidate } from './verified-candidate.mjs';
import { candidateBundle } from './integration-group.mjs';
import { boundaryChecks, boundaryResult, verifyBoundary } from './connector-boundary.mjs';
import { boundaryKey, testingScope } from './testing-permission.mjs';
import { bundleIdentity } from './live-confirmation.mjs';
import { routeMessage } from './verification-routing.mjs';
import {
  copyRoute,
  testCopy,
  reviewWorkingCopy,
  verifyCopyRoute,
  prepareCandidate
} from './working-reconciliation.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const changed = () => fail('The repair inputs changed. Original candidate preserved.', 409);
const recordId = key => 'verification-repair:' + key;

export function repairOffer(app, p, t, c, decision) {
  const b = c?.boundary;
  if (
    !decision?.prepared ||
    !['boundary-held', 'repair-held'].includes(decision.route.kind) ||
    c.correction ||
    b?.status !== 'held' ||
    b.fixture !== true ||
    b.host !== 8 ||
    !Array.isArray(b.missing) ||
    !b.missing.length ||
    !b.missing.every(k => Object.hasOwn(boundaryChecks, k)) ||
    b.key !== boundaryKey(p, t, c) ||
    !testingScope(p, t) ||
    !app.providers
  )
    return;
  const prior = app.store.all('local_settings').find(s => s.id === recordId(b.key));
  let resume;
  if (prior) {
    // One explicitly budgeted continuation. A rejection, manual stop, crash
    // or failed check cannot silently authorize another implementation.
    if (
      prior.projectId !== p.id ||
      prior.ticketId !== t.id ||
      prior.status !== 'held' ||
      prior.stage !== 'implementation' ||
      prior.resumedFrom ||
      prior.unsafe
    )
      return;
    const run = app.store
      .where('runs', 'ticketId', t.id)
      .find(
        r =>
          r.projectId === p.id &&
          r.revision === t.revision &&
          r.missionId === prior.missionId &&
          r.verificationRepair === b.key &&
          r.type === 'execute' &&
          r.status === 'cancelled'
      );
    if (!run || !runTokens(run) || !run.events?.some(e => e.type === 'usage' && e.limitReached === true)) return;
    resume = { runId: run.id, missionId: prior.missionId, draft: prior.draft ?? null };
  }
  const phase = t.phases.find(item => item.status !== 'completed');
  const provider = phase?.assignment?.provider || t.provider;
  const config = reviewSettings(app.store),
    allowed = app.allowedProviders(p.workspace);
  if (
    !allowed.includes(provider) ||
    !capabilities(provider).localFiles ||
    capabilities(provider).billing !== 'subscription' ||
    !config.enabled ||
    !workerProviders.some(
      k =>
        allowed.includes(k) &&
        capabilities(k).billing === 'subscription' &&
        (config.provider === 'auto' || config.provider === k)
    )
  )
    return;
  return { key: b.key, provider, missing: b.missing, ...(resume ? { resume } : {}) };
}

// Derive a separate offline work item from the verifier contract. The original
// live acceptance criterion and any historical grants stay on the ticket.
function repairTask(p, t, copy) {
  const criteria = Object.values(boundaryChecks);
  return {
    id: t.id,
    title: t.title + ' · Signed connector permission checks',
    revision: t.revision,
    status: 'ready',
    requirements: [
      'Offline corrective implementation for signed Build ' +
        copy.preparation.bundle.build +
        '. Missing controls: ' +
        copy.boundary.missing.join(', ') +
        '.',
      'The production connector must enforce each control before account or attachment access. Offline native smoke exercises the real guards with positive and negative fixtures and reports each exact check name once. A constant success or a fixture-only guard is insufficient.',
      'The scoped launcher uses --peyton-connector --scoped-testing from the installed Peyton desktop service. Its hello includes accountBinding (stable opaque per-account identifier, 64 lowercase hex characters, no private data). The host echoes that field on execute. The application must check the current binding. Existing one-shot frames remain compatible.',
      'Trust must be independent of request fields. The ticket workspace is the only permitted root. Preserve the existing attachment and Save As fixtures, test-message selection, size limit and mailbox preservation.',
      'Editable inputs are limited to existing source and test files in this profile: ' +
        p.testProfile.sources.filter(editable).join(', ') +
        '. Build scripts, settings and file modes are fixed.',
      'Local source and offline tests only. No account access, sign-in, credentials, signing, external services or changes to the host. Peyton handles the signed retest.'
    ].join(' '),
    acceptance: criteria.map((name, i) => 'AC' + (i + 1) + '. ' + name).join('\n'),
    phases: [{ id: copy.plan.phaseId, name: 'Build correction', status: 'pending' }],
    questions: [],
    notes: [],
    dependencies: []
  };
}

async function edit(app, p, state, task, root, controller, current, focus, progress) {
  const { store } = app,
    { provider, key } = state.correction,
    phase = task.phases[0];
  const tokenAllowance = turnAllowance(state, store.all('runs'), task.id, true, true);
  if (!tokenAllowance) throw fail('Insufficient budget for both correction and review.', 409);
  const project = {
    id: p.id,
    name: p.name,
    workspace: p.workspace,
    path: root,
    context: { repairSource: focus },
    autonomy: 'L4',
    localWorkers: true,
    testProfile: p.testProfile,
    folderAccess: { mode: 'read-write', path: root },
    permissions: []
  };
  const input = { type: 'execute', brief: '', project, ticket: task, phase, allowEdits: true, history: [] };
  const prompt = buildPrompt(input);
  const run = {
    id: id(),
    type: 'execute',
    provider,
    model: '',
    effort: capabilities(provider).reasoningEffort ? 'medium' : 'none',
    verificationRepair: key,
    missionId: state.runId,
    projectId: p.id,
    ticketId: task.id,
    revision: task.revision,
    phaseId: phase.id,
    phaseName: phase.name,
    status: 'running',
    startedAt: now(),
    events: [],
    allowEdits: true,
    tokenAllowance,
    fileAccess: { mode: 'read-write' },
    context: {
      project: { id: p.id, workspace: p.workspace, localWorkers: true },
      ticket: { id: task.id, title: task.title }
    },
    efficiency: {
      skillPolicyVersion,
      skills: selectedSkills(input).map(({ id, sha256 }) => ({ id, sha256 })),
      promptBytes: Buffer.byteLength(prompt),
      focusBytes: Buffer.byteLength(JSON.stringify(focus)),
      locations: focus.excerpts.map(({ path, start, end }) => ({ path, start, end }))
    }
  };
  const artifactDir = join(app.dataDir, 'runs', run.id);
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  current();
  store.put('runs', run);
  progress.started(run.id);
  const { signal } = controller;
  try {
    const raw = await app.providers.get(provider).run({
      run,
      prompt,
      directory: root,
      artifactDir,
      images: [],
      credentials: null,
      signal,
      onEvent: event => {
        if (signal.aborted) return;
        store.appendRunEvent(run.id, { ...event, at: now() });
        if (event.type === 'file_change' && ['completed', 'succeeded'].includes(event.status)) progress.checkpoint();
        if (event.limitReached || (event.type === 'usage' && runTokens(store.get('runs', run.id)) >= tokenAllowance))
          controller.abort();
      }
    });
    current();
    const result = validateResult(raw, 'execute'),
      saved = store.get('runs', run.id);
    store.put('runs', { ...saved, status: 'succeeded', endedAt: now(), usage: runUsage(saved), result });
    if (!runTokens(saved)) throw fail('Correction usage is unavailable. No further model call.', 409);
    if (
      result.outcome !== 'completed' &&
      !(result.outcome === 'blocked' && result.blocker?.kind === 'capability_unavailable')
    )
      throw fail('The worker could not finish this correction. Review the saved run.', 409);
    return run.id;
  } catch (error) {
    const saved = store.get('runs', run.id);
    if (saved.status === 'running')
      store.put('runs', {
        ...saved,
        endedAt: now(),
        usage: runUsage(saved),
        status: signal.aborted ? 'cancelled' : 'failed',
        error: 'Correction incomplete. No automatic retry.'
      });
    throw error;
  }
}

function inspectEdit(before, after, p) {
  const changes = [];
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    const a = before.files.get(path),
      b = after.files.get(path);
    if (a?.hash === b?.hash && a?.mode === b?.mode) continue;
    if (!b || a?.mode !== b.mode || !p.testProfile.sources.includes(path) || !editable(path))
      throw fail('Correction changed files outside the approved source and test inputs.', 409);
    changes.push({ path, before: a.bytes, after: b.bytes });
  }
  if (!changes.some(f => !isTestFile(f.path) && !/(?:^|\/)test[_-]/i.test(f.path)))
    throw fail('No implementation change was made. Original candidate preserved.', 409);
  if (assessTestChanges(changes).findings.length) throw fail('A test integrity concern stopped the correction.', 409);
  return changes.map(c => c.path);
}

export async function correctCandidate(app, p, state, original, controller, current) {
  const { store, sourceControl } = app,
    { key } = state.correction,
    { signal } = controller;
  const t = store.get('tickets', original.plan.ticketId);
  const check = () => candidateBundle(app, p.id, original.preparation.bundle.key);
  const guard = () => {
    current();
    if (!same(original, store.get('local_settings', original.id)) || !same(t, store.get('tickets', t.id)))
      throw changed();
  };
  if (
    !state.offlineRecovery ||
    !state.limits.localWorkers ||
    !state.limits.subscriptionOnly ||
    state.testingVersion ||
    state.reviewCopy ||
    state.ticketIds.length !== 1 ||
    state.ticketIds[0] !== t.id ||
    state.level !== 'L4' ||
    !same(state.correction, repairOffer(app, p, t, original, copyRoute(store, p, t, original)))
  )
    throw changed();
  await check();
  guard();
  const resume = state.correction.resume;
  const attempt = {
    ...(resume ? { resumedFrom: resume.runId, draft: resume.draft } : {}),
    unsafe: false,
    runId: null,
    id: recordId(key),
    projectId: p.id,
    ticketId: t.id,
    missionId: state.runId,
    at: now(),
    status: 'running',
    stage: 'implementation'
  };
  store.atomic(() => {
    const previous = store.all('local_settings').find(r => r.id === attempt.id);
    if (
      resume
        ? !previous || previous.missionId !== resume.missionId || previous.resumedFrom || previous.status !== 'held'
        : previous
    )
      throw changed();
    if (previous) store.put('local_settings', { ...previous, id: attempt.id + ':prior:' + previous.missionId });
    store.put('local_settings', attempt);
  });
  const record = update => {
    Object.assign(attempt, update);
    store.put('local_settings', { ...attempt });
  };
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-correction-')));
  try {
    const { plan, pinned } = original,
      task = repairTask(p, t, original);
    const checkout = (checkout, expected, sourceHash, correction = undefined) =>
      sourceControl.reconciliation(p, t, plan, { pinned, expected, sourceHash, checkout, correction });
    let work = join(dir, 'work');
    await checkout(work, original.checkpoint.sha, original.source);
    const before = await sourceControl.candidate(p, work);
    if (!before || before.hash !== original.source) throw changed();
    const base = { key, parent: original.checkpoint.sha };
    let initial = before;
    if (resume?.draft) {
      const restored = join(dir, 'partial');
      await sourceControl.reconciliation(p, t, plan, {
        pinned,
        correction: base,
        draft: true,
        checkout: restored,
        expected: resume.draft.sha,
        sourceHash: resume.draft.source
      });
      initial = await sourceControl.candidate(p, restored);
      if (!initial || initial.hash !== resume.draft.source) throw changed();
      inspectEdit(before, initial, p);
      work = restored;
    }
    const priorEvents = resume ? store.runEvents(resume.runId, { limit: 200 }) : [];
    const previousLocations = resume ? (store.get('runs', resume.runId).efficiency?.locations ?? []) : [];
    const focus = {
      checkpoint: resume?.draft?.sha ?? original.checkpoint.sha,
      ...(resume ? { previousRun: resume.runId, partialFiles: resume.draft?.files ?? [] } : {}),
      ...repairFocus(initial, p.testProfile.sources, task.acceptance, {
        events: priorEvents,
        previousLocations,
        changed: resume?.draft?.files
      })
    };
    // Coalesce bursts of edits. Only the host can create local draft refs.
    // Always drain writes before disposing of the checkout, including on abort.
    let pending,
      dirty = false;
    const save = async () => {
      const snapshot = await sourceControl.candidate(p, work);
      if (!snapshot) throw changed();
      if (snapshot.hash === attempt.draft?.source) return;
      if (snapshot.hash === before.hash) {
        if (attempt.draft) record({ draft: null, unsafe: true });
        return;
      }
      const files = inspectEdit(before, snapshot, p);
      const current = () => {
        if (
          !same(original, store.get('local_settings', original.id)) ||
          store.get('local_settings', attempt.id).missionId !== state.runId
        )
          throw changed();
      };
      const draft = await sourceControl.reconciliation(p, t, plan, {
        pinned,
        correction: base,
        draft: true,
        previous: attempt.draft?.sha,
        source: snapshot,
        current
      });
      current();
      record({ draft: { ...draft, files } });
    };
    const saveDraft = () => {
      dirty = true;
      pending ??= (async () => {
        while (dirty) {
          dirty = false;
          try {
            await save();
          } catch {
            record({ unsafe: true });
          }
        }
      })().finally(() => {
        pending = undefined;
      });
    };
    let runId;
    try {
      runId = await edit(app, p, state, task, work, controller, guard, focus, {
        started: id => record({ runId: id }),
        checkpoint: saveDraft
      });
    } catch (error) {
      if (signal.aborted && attempt.runId) saveDraft();
      throw error;
    } finally {
      await pending;
    }
    const source = await sourceControl.candidate(p, work);
    const files = inspectEdit(before, source, p);
    await check();
    guard();
    const correction = { key, parent: original.checkpoint.sha, runId };
    const checkpoint = await sourceControl.reconciliation(p, t, plan, { pinned, correction, source, current: guard });
    record({ stage: 'local checks', checkpoint, files, runId });
    // Discard all generated files. Only Git-tracked source enters the retest.
    const root = join(dir, 'retest');
    await checkout(root, checkpoint.sha, source.hash, correction);
    guard();
    const project = { ...p, path: root, permissions: [], signing: null };
    const { report, checks } = await testCopy(
      app,
      project,
      root,
      join(dir, 'results'),
      source.hash,
      original.preparation.checks,
      original.ticketIds.map(k => store.get('tickets', k)),
      signal,
      guard,
      {}
    );
    if (report.managedSource !== source.hash || !(await sameCandidateFiles(project, report))) throw changed();
    const smoke = report.checks.find(c => c.kind === 'native-smoke' && c.passed);
    const identity = bundleIdentity(project, p.signing.bundle);
    const proof = boundaryResult(
      {
        format: 'peyton-native-smoke',
        passed: !!smoke,
        build: smoke?.nativeBuild,
        version: smoke?.nativeVersion,
        checks: smoke?.details
      },
      identity,
      testingScope(p, t)
    );
    record({ proof, checks, build: identity.build });
    if (proof.status !== 'passed')
      throw fail('The rebuilt app still lacks required permission evidence. No repeat.', 409);
    const bundle = await retainCandidate(app.dataDir, root, p, report);
    if (!bundle || bundle.build === original.preparation.bundle.build) throw changed();
    await check();
    guard();
    let copy = store.put('local_settings', {
      id: 'working-copy:trial:' + key,
      projectId: p.id,
      plan,
      pinned,
      checkpoint,
      correction,
      source: source.hash,
      ticketIds: original.ticketIds,
      at: now(),
      candidate: true,
      passed: true,
      checks,
      probes: [],
      bundle,
      message: 'Correction passed local checks. Independent review pending.'
    });
    record({ stage: 'independent review' });
    copy = await reviewWorkingCopy(app, p, state, copy, controller, guard, task);
    const review = store.get('runs', copy.reviewRunId);
    record({ reviewRunId: review.id });
    if (
      !runTokens(review) ||
      review.review?.verdict !== 'approve' ||
      review.review.findings.some(f => f.severity !== 'minor') ||
      review.review.criteria.length !== 4 ||
      !Object.values(boundaryChecks).every((_, i) =>
        review.review.criteria.some(c => c.id === 'AC' + (i + 1) && c.status === 'met' && c.evidence.trim())
      )
    )
      throw fail('Independent review did not confirm every correction. See the saved findings.', 409);
    record({ stage: 'signed retest' });
    copy = await verifyCopyRoute(app, p, copy, guard);
    copy = await prepareCandidate(app, p, copy, signal, guard);
    copy = await verifyBoundary(app, p, copy, signal, guard);
    if (
      copy.boundary?.status !== 'passed' ||
      copy.preparation?.status !== 'passed' ||
      copy.preparation.bundle.build === original.preparation.bundle.build
    )
      throw fail('Signed retest incomplete. Original candidate preserved.', 409);
    await candidateBundle(app, p.id, copy.preparation.bundle.key);
    await check();
    guard();
    if (!same(copy, store.get('local_settings', copy.id))) throw changed();
    return store.atomic(() => {
      record({ status: 'passed', stage: 'complete', signedBuild: copy.preparation.bundle.build });
      store.put('local_settings', {
        ...original,
        id: 'working-copy:prior:' + key,
        message: 'Previous signed candidate · Build ' + original.preparation.bundle.build
      });
      store.put('local_settings', { id: copy.id, archived: true });
      return store.put('local_settings', { ...copy, id: original.id });
    });
  } catch (error) {
    const stopped = attempt.runId && store.get('runs', attempt.runId);
    const budget = attempt.stage === 'implementation' && stopped?.events?.some(e => e.limitReached === true);
    const reason = budget
      ? 'Implementation paused after ' +
        runTokens(stopped).toLocaleString('en-US') +
        ' reported tokens. ' +
        (attempt.unsafe
          ? 'The partial copy could not be verified and cannot be resumed.'
          : attempt.draft
            ? 'Partial edits saved locally.'
            : 'No validated edit was saved.')
      : signal.aborted
        ? 'Correction stopped or reached its budget.'
        : error.status === 409
          ? error.message
          : 'Correction could not finish.';
    record({ status: 'held', reason });
    guard();
    const route = copyRoute(store, p, t, original).route;
    return store.put('local_settings', { ...original, verificationRoute: route, message: routeMessage(route) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

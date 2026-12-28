// An unresolved *product* check can supply a bounded correction. Never turn
// a missing login, consent, interrupted probe or ordinary test outage into code.
import {
  diagnose,
  checkLocations,
  exploration,
  implementationContext,
  repairBudget,
  strategy,
  testInput
} from './repair-diagnosis.mjs';
import { editable, repairFocus } from './repair-focus.mjs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fail, id, now } from './store.mjs';
import { capabilities, workerProviders } from './providers.mjs';
import { buildPrompt, validateResult } from './workers.mjs';
import { selectedSkills, skillPolicyVersion } from './worker-skills.mjs';
import { runTokens, turnAllowance } from './mission-budget.mjs';
import { runUsage } from './ai-usage.mjs';
import { blockingFindings, reviewFeedback, reviewSettings } from './code-review.mjs';
import { ancestors, priorFailures, recovery } from './repair-progress.mjs';
import { comparableFailure, compareEnvironments } from './check-environment.mjs';
import { failedTarget, reviewTarget, stalledTarget } from './review-repair.mjs';
import { connectorProbe, smokeContract } from './connector-compatibility.mjs';
import { assessTestChanges } from './test-integrity.mjs';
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
  /** @type {{runId:string, missionId:string, reviewedFix?:string, failedCheck?:string, selectedOnly?:boolean, stalledRun?:string, beforeReview?:string, previousReview?:string, source?:string, count?:number, digest?:string, draft?:{sha:string,source:string,files:string[],testsOnly:boolean}|null, verifyOnly?:boolean, clean?:boolean}|undefined} */
  let resume =
    failedTarget(app.store, p, t, c, prior) ??
    reviewTarget(app.store, p, t, c, prior) ??
    stalledTarget(app.store, p, t, c, prior)?.resume;
  if (prior && !resume) {
    // Keep allowance stops separate from the single review response.
    if (
      prior.projectId !== p.id ||
      prior.ticketId !== t.id ||
      prior.status !== 'held' ||
      prior.stage !== 'implementation'
    )
      return;
    if (prior.interrupted || prior.verifyOnly || prior.previousReview || prior.failedCheck) return;
    const run = app.store
      .where('runs', 'ticketId', t.id)
      .find(
        r =>
          r.id === prior.runId &&
          r.projectId === p.id &&
          r.revision === t.revision &&
          r.missionId === prior.missionId &&
          r.verificationRepair === b.key &&
          r.type === 'execute' &&
          r.status === 'cancelled'
      );
    if (!run || !runTokens(run)) return;
    const verifyOnly = !prior.unsafe && !prior.checkpoint && prior.draft?.testsOnly === false;
    if (!(verifyOnly && run.allowanceReached) && !run.events?.some(e => e.type === 'usage' && e.limitReached === true))
      return;
    // A pre-diagnosis worker could discard a test-only edit. Never restore
    // unverified bytes. Offer a single clean strategy change only on a proven
    // historical read loop and a versioned, explicitly selected new plan.
    const clean =
      !prior.strategy &&
      prior.resumedFrom &&
      prior.unsafe &&
      !prior.draft &&
      !prior.checkpoint &&
      exploration(run.events, p.testProfile.sources).loop;
    // Older versions stopped the entire mission at a worker limit. Even if
    // the edit was itself a continuation, verification cannot start a writer.
    if ((prior.unsafe || prior.resumedFrom) && !clean && !verifyOnly) return;
    resume = {
      runId: run.id,
      missionId: prior.missionId,
      draft: prior.draft ?? null,
      ...(verifyOnly ? { verifyOnly: true } : {}),
      ...(clean ? { clean: true } : {})
    };
  }
  const phase = t.phases.find(item => item.status !== 'completed');
  const provider = phase?.assignment?.provider || t.provider;
  const config = reviewSettings(app.store, p.workspace),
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
  return { key: b.key, strategy, provider, missing: b.missing, ...(resume ? { resume } : {}) };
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
  const history = store.all('runs');
  const ceiling = repairBudget(state, history, task.id, 'implementation');
  const allocation = repairBudget(state, history, task.id, progress.stage());
  if (!ceiling || !allocation) throw fail('Insufficient budget for both correction and review.', 409);
  const focused = !!focus.focused;
  const tokenAllowance = focused ? Math.min(220000, ceiling.allowance) : ceiling.allowance;
  if (focused) allocation.allowance = Math.min(allocation.allowance, tokenAllowance);
  const worker = new AbortController();
  const activity = [];
  let looping = false;
  const project = {
    id: p.id,
    name: p.name,
    workspace: p.workspace,
    path: root,
    context: { repairSource: focus },
    autonomy: 'L4',
    localWorkers: true,
    // On the direct path the clean checkout and host own all test execution.
    testProfile: focused ? undefined : progress.directed ? { ...p.testProfile, commands: [] } : p.testProfile,
    folderAccess: { mode: 'read-write', path: root },
    permissions: []
  };
  const diagnosis = focus.diagnosis;
  const assignment = {
    ...task,
    completion: {
      revision: task.revision,
      gaps: diagnosis.missing,
      criteria: diagnosis.missing.map(id => ({ id, state: 'missing' })),
      repair: {
        stage: progress.directed ? 'implementation' : 'diagnosed',
        checkpoint: focus.checkpoint,
        remaining: diagnosis.missing,
        previousReads: diagnosis.history,
        verificationOwner: progress.directed ? 'Peyton host after edit' : 'worker and host',
        files: [...new Set(diagnosis.locations.map(a => a.file))],
        issues: diagnosis.observations,
        ...(focus.failedCheck ? { failedCheck: focus.failedCheck } : {}),
        requiredOfflineCompatibility: smokeContract
      }
    }
  };
  const input = {
    type: 'execute',
    brief: '',
    project,
    ticket: assignment,
    phase:
      focused || (progress.directed && !progress.review && !focus.failedCheck)
        ? { ...phase, name: 'Implement diagnosed correction · host runs checks' }
        : phase,
    allowEdits: true,
    history:
      progress.review && !focus.failedCheck
        ? [
            {
              id: progress.review.id,
              phase: progress.review.phaseName,
              revision: task.revision,
              result: { outcome: 'changes_requested', summary: reviewFeedback(progress.review.review) }
            }
          ]
        : []
  };
  const prompt = buildPrompt(input);
  const run = {
    id: id(),
    type: 'execute',
    provider,
    model: '',
    effort: capabilities(provider).reasoningEffort ? 'medium' : 'none',
    verificationRepair: key,
    ...(progress.review ? { previousReview: progress.review.id } : {}),
    ...(focus.failedCheck ? { failedCheck: focus.checkpoint } : {}),
    missionId: state.runId,
    projectId: p.id,
    ticketId: task.id,
    revision: task.revision,
    phaseId: phase.id,
    phaseName: input.phase.name,
    status: 'running',
    startedAt: now(),
    events: [],
    allowEdits: true,
    tokenAllowance,
    ...(focused ? { focusedRepair: true } : {}),
    repairLimit: allocation.allowance,
    allocation,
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
  const signal = AbortSignal.any([controller.signal, worker.signal]);
  const advance = stage => {
    const limit = repairBudget(state, history, task.id, stage)?.allowance;
    if (limit && !signal.aborted) {
      looping = false;
      // Once a focused change is safely checkpointed, hand execution to
      // the host at the next measured usage boundary.
      run.repairLimit = focused ? 1 : limit;
      store.put('runs', { ...store.get('runs', run.id), repairLimit: run.repairLimit, progressStage: stage });
    }
  };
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
        if (
          ['file_change', 'command_execution'].includes(event.type) &&
          ['completed', 'succeeded'].includes(event.status)
        ) {
          activity.push(event);
          if (activity.length > 200) activity.shift();
          progress.checkpoint(advance);
          const stage = progress.stage();
          const reads = exploration(activity, p.testProfile.sources);
          // Request a yield on the next provider usage receipt, not between
          // counters. No redirect is allowed without a measured first turn.
          looping = stage === 'explore' && reads.loop;
          run.repairLimit =
            looping || (focused && run.repairLimit === 1)
              ? 1
              : Math.min(tokenAllowance, repairBudget(state, history, task.id, stage)?.allowance ?? 1);
          if (looping) progress.repeated(reads);
        }
        if (
          event.type === 'usage' &&
          (event.limitReached === true || runTokens(store.get('runs', run.id)) >= tokenAllowance)
        )
          worker.abort(looping && event.limitReached ? 'redirect' : 'allowance');
      }
    });
    signal.throwIfAborted();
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
    return { runId: run.id, yielded: false };
  } catch (error) {
    const saved = store.get('runs', run.id);
    const yielded = worker.signal.aborted && !controller.signal.aborted && runTokens(saved) > 0;
    const redirect = yielded && worker.signal.reason === 'redirect' && runTokens(saved) < tokenAllowance;
    if (saved.status === 'running')
      store.put('runs', {
        ...saved,
        endedAt: now(),
        usage: runUsage(saved),
        status: signal.aborted ? 'cancelled' : 'failed',
        ...(yielded && !redirect ? { allowanceReached: true } : {}),
        error: redirect
          ? 'Repeated reads. Redirected to implementation.'
          : yielded
            ? 'Implementation allowance reached. Check the saved draft and verification results.'
            : 'Correction incomplete. No automatic retry.'
      });
    if (redirect) return null;
    if (yielded) return { runId: run.id, yielded: true };
    throw error;
  }
}

export function inspectEdit(before, after, p, partial = false) {
  const changes = [];
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    const a = before.files.get(path),
      b = after.files.get(path);
    if (a?.hash === b?.hash && a?.mode === b?.mode) continue;
    if (!b || a?.mode !== b.mode || !p.testProfile.sources.includes(path) || !editable(path))
      throw fail('Correction changed files outside the approved source and test inputs.', 409);
    changes.push({ path, before: a.bytes, after: b.bytes });
  }
  const testsOnly = !changes.some(f => !testInput(f.path));
  if (!changes.length || (!partial && testsOnly))
    throw fail('No implementation change was made. Original candidate preserved.', 409);
  if (assessTestChanges(changes).findings.length) throw fail('A test integrity concern stopped the correction.', 409);
  return { files: changes.map(c => c.path), testsOnly };
}

export async function correctCandidate(app, p, state, original, controller, current) {
  let correction = state.correction,
    receipt = original;
  // Each transition needs new evidence, a new checkpoint and measured usage.
  // No new clock, ticket allowance or permission is created by a transition.
  while (true) {
    receipt = await repairRound(app, p, { ...state, correction }, receipt, controller, current);
    if (
      state.correction.resume?.verifyOnly ||
      receipt.correction ||
      !repairBudget(state, app.store.all('runs'), original.plan.ticketId, 'implementation')
    )
      break;
    current();
    const t = app.store.get('tickets', original.plan.ticketId);
    correction = repairOffer(app, p, t, receipt, copyRoute(app.store, p, t, receipt));
    if (correction?.resume?.selectedOnly || (!correction?.resume?.reviewedFix && !correction?.resume?.failedCheck))
      break;
  }
  return receipt;
}

async function repairRound(app, p, state, original, controller, current) {
  const { store, sourceControl } = app,
    { key } = state.correction,
    { signal } = controller;
  const t = store.get('tickets', original.plan.ticketId);
  const resume = state.correction.resume;
  const reviewedFix = resume?.reviewedFix;
  const failedCheck = resume?.failedCheck;
  const saved = (reviewedFix || failedCheck) && store.get('local_settings', recordId(key));
  const prior = resume?.stalledRun ? stalledTarget(store, p, t, original, saved)?.parent : saved;
  if (resume?.stalledRun && !prior) throw changed();
  const previousReview = reviewedFix && store.get('runs', resume.previousReview ?? resume.runId);
  const findings = previousReview ? blockingFindings(previousReview.review) : [];
  const check = () => candidateBundle(app, p.id, original.preparation.bundle.key);
  const guard = () => {
    signal.throwIfAborted();
    current();
    if (
      prior &&
      !same(
        resume,
        resume?.stalledRun
          ? stalledTarget(store, p, t, original, saved)?.resume
          : (failedCheck ? failedTarget : reviewTarget)(store, p, t, original, prior)
      )
    )
      throw changed();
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
  const steps = prior
    ? [...ancestors(prior), { sha: prior.checkpoint.sha, kind: failedCheck ? 'checks' : 'review' }]
    : [];
  const attempt = {
    steps,
    ...(resume?.stalledRun ? { focusedRetry: resume.stalledRun } : {}),
    failureHistory: prior ? priorFailures(prior) : [],
    ...(prior && (prior.checks || prior.baseline) ? { baseline: prior.checks ?? prior.baseline } : {}),
    ...(resume ? { resumedFrom: resume.runId, draft: resume.draft } : {}),
    ...(resume?.verifyOnly ? { verifyOnly: true } : {}),
    ...(reviewedFix ? { previousReview: previousReview.id, reviewedFix, findingCount: findings.length } : {}),
    ...(resume?.beforeReview ? { beforeReview: resume.beforeReview } : {}),
    ...(failedCheck ? { failedCheck } : {}),
    strategy,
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
        ? !previous ||
          previous.missionId !== (resume.stalledRun ? saved.missionId : resume.missionId) ||
          (previous.resumedFrom && !resume.clean && !resume.verifyOnly && !prior) ||
          (prior && !same(previous, saved)) ||
          previous.status !== 'held'
        : previous
    )
      throw changed();
    if (previous)
      store.put('local_settings', {
        ...previous,
        id:
          attempt.id +
          ':prior:' +
          previous.missionId +
          (resume?.stalledRun ? ':yield:' + resume.stalledRun : failedCheck ? ':failed:' + failedCheck : '')
      });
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
    const base = {
      key,
      parent: original.checkpoint.sha,
      contract: true,
      steps,
      ...(resume?.beforeReview ? { beforeReview: resume.beforeReview } : {}),
      ...(reviewedFix ? { reviewedFix, previousReview: previousReview.id } : {}),
      ...(failedCheck ? { failedCheck } : {})
    };
    let editBase = before;
    let failure = prior?.failure;
    const baseline = attempt.baseline ?? original.preparation.checks;
    const localChecks = (root, output, hash) =>
      testCopy(
        app,
        { ...p, path: root, permissions: [], signing: null },
        root,
        join(dir, output),
        hash,
        baseline,
        original.ticketIds.map(k => store.get('tickets', k)),
        signal,
        guard,
        {
          connectorProbe,
          minimumTests: Math.max(0, ...attempt.failureHistory.map(f => (f.completedTests ?? 0) + (f.total ?? 0)))
        }
      );
    if (prior) {
      work = join(dir, 'reviewed');
      const parent = {
        key,
        parent: base.parent,
        steps: steps.slice(0, -1)
      };
      await checkout(work, failedCheck ?? reviewedFix, resume.source, parent);
      guard();
      editBase = await sourceControl.candidate(p, work);
      if (!editBase || editBase.hash !== resume.source) throw changed();
      inspectEdit(before, editBase, p);
      if (failedCheck && !failure) {
        record({ stage: 'reproducing failed check' });
        const replay = join(dir, 'replay');
        await checkout(replay, failedCheck, resume.source, parent);
        guard();
        try {
          await localChecks(replay, 'replay-results', resume.source);
        } catch (error) {
          guard();
          if (!error.checkFailure?.repairable) throw error;
          failure = error.checkFailure;
        }
        if (!failure) throw fail('The previous check failure did not reproduce. No edit was started.', 409);
      }
      if (comparableFailure(failure)) {
        record({ stage: 'comparing test environments' });
        failure = await compareEnvironments({
          failure,
          command: p.testProfile.commands[failure.step],
          dir,
          signal,
          guard,
          checkout: root => checkout(root, failedCheck, resume.source, parent),
          alternateRoot: app.verificationOptions?.diagnosticRoot,
          run: app.verificationOptions?.commandImpl
        });
        if (
          resume.stalledRun &&
          (!failure.exception || failure.exception === prior.failure?.exception) &&
          !failure.comparison.outputSensitive
        )
          throw fail('Environment comparison provided no new evidence. No edit was started.', 409);
      }
      if (failure) record({ diagnosedFailure: failure, failureHistory: [...attempt.failureHistory, failure] });
    }
    const restore = async (draft, restored) => {
      await sourceControl.reconciliation(p, t, plan, {
        pinned,
        correction: base,
        draft: true,
        checkout: restored,
        expected: draft.sha,
        sourceHash: draft.source
      });
      const snapshot = await sourceControl.candidate(p, restored);
      guard();
      if (!snapshot || snapshot.hash !== draft.source) throw changed();
      inspectEdit(editBase, snapshot, p, true);
      return snapshot;
    };
    const implement = async () => {
      let initial = editBase;
      if (resume?.draft) {
        work = join(dir, 'partial');
        initial = await restore(resume.draft, work);
      }
      const priorEvents = resume ? store.runEvents(resume.runId, { limit: 200 }) : [];
      const previousLocations = resume ? (store.get('runs', resume.runId).efficiency?.locations ?? []) : [];
      const diagnosis = diagnose(initial, p.testProfile.sources, original.boundary, priorEvents);
      if (resume?.clean && !diagnosis.history.loop) throw changed();
      const previous = prior || (resume && store.get('local_settings', attempt.id + ':prior:' + resume.missionId));
      if (
        previous?.diagnosis?.strategy === strategy &&
        previous.diagnosis.source === initial.hash &&
        previous.diagnosis.key === key
      ) {
        diagnosis.locations = previous.diagnosis.locations;
        diagnosis.observations = previous.diagnosis.observations;
      }
      if (failure) {
        const locations = checkLocations(initial, p.testProfile.sources, failure);
        if (locations.length) diagnosis.locations = locations;
      } else if (reviewedFix) {
        const lines = findings.filter(f => f.line > 0).map(f => ({ file: f.file, line: f.line, kind: 'review' }));
        diagnosis.locations = [...lines, ...diagnosis.locations].sort((a, b) => a.line - b.line);
      }
      const directed = !!prior || diagnosis.history.loop || !!resume?.draft || !!resume?.clean;
      record({ diagnosis, stage: 'implementation', directed });
      const focus = {
        diagnosis,
        ...(reviewedFix && !failure ? { blockingFindings: findings } : {}),
        ...(failure
          ? {
              failedCheck: failure,
              previousCorrection: {
                status: 'implemented, pending checks and independent review',
                files: prior.files,
                preserve: findings.map(f => f.breaks)
              }
            }
          : {}),
        oneShotLaunch: {
          flags: ['--peyton-connector'],
          workspaceEnvironment: 'PEYTON_TEST_ROOT',
          accountBindingEcho: false
        },
        launch: {
          mode: 'scoped-testing',
          workspace: 'PEYTON_TEST_ROOT',
          authority: 'authenticated desktop parent only, never the environment or request alone',
          desktopService: {
            executable: 'Peyton.app/Contents/Resources/node/bin/node',
            entry: 'Peyton.app/Contents/Resources/app/scripts/desktop-server.mjs'
          },
          workspaceSource: 'launch environment after caller verification',
          applicationEvidence: 'offline native smoke report from production guards',
          cwd: 'retained app bundle outside ticket workspace',
          transport: 'inherited file descriptors 3 and 4',
          accessOrder: ['caller', 'destination', 'replay', 'account binding', 'account access']
        },
        checkpoint: failedCheck ?? reviewedFix ?? resume?.draft?.sha ?? original.checkpoint.sha,
        ...(resume ? { previousRun: resume.runId, partialFiles: resume.draft?.files ?? [] } : {}),
        ...repairFocus(initial, p.testProfile.sources, task.acceptance, {
          events: priorEvents,
          previousLocations,
          locations: diagnosis.locations,
          changed: resume?.draft?.files
        })
      };
      // Coalesce bursts of edits. Only the host can create local draft refs.
      // Always drain writes before disposing of the checkout, including on abort.
      let pending,
        dirty = false;
      let onProgress;
      const save = async () => {
        const snapshot = await sourceControl.candidate(p, work);
        if (!snapshot) throw changed();
        if (snapshot.hash === attempt.draft?.source) return;
        if (snapshot.hash === editBase.hash) {
          if (attempt.draft) record({ draft: null, unsafe: true });
          return;
        }
        const { files, testsOnly } = inspectEdit(editBase, snapshot, p, true);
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
        record({ draft: { ...draft, files, testsOnly } });
        onProgress?.(testsOnly ? 'tests' : 'implementation');
      };
      const saveDraft = (advance = undefined) => {
        onProgress = advance;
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
      const dispatch = (directed, context) =>
        edit(app, p, state, task, work, controller, guard, context, {
          directed,
          review: previousReview,
          stage: () =>
            attempt.draft
              ? attempt.draft.testsOnly
                ? 'tests'
                : 'implementation'
              : directed
                ? 'implementation'
                : 'explore',
          started: id => record({ runId: id }),
          checkpoint: saveDraft,
          repeated: reads => record({ repeated: reads })
        });
      let result;
      try {
        result = await dispatch(directed, directed ? implementationContext(initial, diagnosis, focus) : focus);
        if (!result) {
          await pending;
          guard();
          const latest = await sourceControl.candidate(p, work);
          if (directed || attempt.unsafe || !latest || latest.hash !== initial.hash || attempt.draft) throw changed();
          const prior = store.get('runs', attempt.runId);
          const fresh = diagnose(latest, p.testProfile.sources, original.boundary, prior.events);
          record({ directed: true, redirectedFrom: prior.id, diagnosis: fresh });
          result = await dispatch(
            true,
            implementationContext(latest, fresh, { ...focus, diagnosis: fresh, previousRun: prior.id })
          );
          if (!result) throw changed();
        }
        if (result.yielded) {
          await pending;
          guard();
          saveDraft();
        }
      } catch (error) {
        if (signal.aborted && attempt.runId) saveDraft();
        throw error;
      } finally {
        await pending;
      }
      return result;
    };
    const { runId, yielded } = resume?.verifyOnly ? { runId: resume.runId, yielded: true } : await implement();
    guard();
    if (yielded) {
      record({ runId, yielded: true });
      if (
        attempt.unsafe ||
        !attempt.draft ||
        (attempt.draft.testsOnly && !failedCheck) ||
        !turnAllowance(state, store.all('runs'), t.id, false)
      )
        throw fail('A safe implementation checkpoint and review budget are required.', 409);
      record({ stage: 'checkpoint verification' });
    }
    const source = yielded ? await restore(attempt.draft, join(dir, 'verify')) : await sourceControl.candidate(p, work);
    if (!source) throw changed();
    if (prior) inspectEdit(editBase, source, p, !!failedCheck);
    const { files } = inspectEdit(before, source, p);
    if (yielded) record({ verifiedDraft: attempt.draft.sha });
    await check();
    guard();
    const correction = { ...base, runId };
    const checkpoint = await sourceControl.reconciliation(p, t, plan, { pinned, correction, source, current: guard });
    record({ stage: 'local checks', checkpoint, files, runId, source: source.hash });
    // Discard all generated files. Only Git-tracked source enters the retest.
    const root = join(dir, 'retest');
    await checkout(root, checkpoint.sha, source.hash, correction);
    guard();
    const project = { ...p, path: root, permissions: [], signing: null };
    const { report, checks } = await localChecks(root, 'results', source.hash);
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
    if (!bundle || bundle.build === original.preparation.bundle.build || bundle.build === prior?.build) throw changed();
    await check();
    guard();
    let copy = store.put('local_settings', {
      id: 'working-copy:trial:' + key + (reviewedFix ? ':review' : ''),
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
    copy = await reviewWorkingCopy(
      app,
      p,
      state,
      copy,
      controller,
      guard,
      task,
      previousReview ? [previousReview.review] : []
    );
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
    const budget = !signal.aborted && attempt.stage === 'implementation' && stopped?.allowanceReached;
    const reason = budget
      ? 'Implementation paused after ' +
        runTokens(stopped).toLocaleString('en-US') +
        ' reported tokens. ' +
        (attempt.unsafe
          ? 'The partial copy could not be verified and cannot be resumed.'
          : attempt.draft
            ? attempt.draft.testsOnly
              ? 'Test-only checkpoint saved locally. Implementation is still required.'
              : 'Partial edits saved locally.'
            : 'No validated edit was saved.')
      : signal.aborted
        ? 'Correction stopped or reached its budget.'
        : error.status === 409
          ? error.message
          : 'Correction could not finish.';
    const progress =
      error.checkFailure?.repairable && attempt.stage === 'local checks'
        ? recovery({ ...attempt, failure: error.checkFailure })
        : undefined;
    record({
      status: 'held',
      reason: progress ? reason + ' · ' + progress.reason : reason,
      interrupted: signal.aborted,
      ...(error.checkFailure ? { failure: error.checkFailure } : {})
    });
    guard();
    const route = copyRoute(store, p, t, original).route;
    return store.put('local_settings', { ...original, verificationRoute: route, message: routeMessage(route) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

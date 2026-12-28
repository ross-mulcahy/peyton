import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fail, now, id } from './store.mjs';
import { failureSummary } from './check-failure.mjs';
import { hostEvidence, reviewChecks, verificationRoute, routeMessage } from './verification-routing.mjs';
import { boundaryDecision } from './connector-boundary.mjs';
import { signingPlan, preparedRoute, prepareSignedCopy } from './signed-candidate.mjs';
import { connectorGrant, verifyConnectorSnapshot } from './app-connector.mjs';
import { bundleIdentity } from './live-confirmation.mjs';
import { dirname, basename } from 'node:path';
import { currentGroup, recheck, candidateBundle } from './integration-group.mjs';
import { candidateMembers, retainCandidate } from './verified-candidate.mjs';
import { stoppedBuild } from './checkpoint-review.mjs';
import { compose } from './integration.mjs';
import { scanFolder, changesBetween } from './ticket-workspace.mjs';
import { runVerification, sameCandidateFiles } from './verification.mjs';
import { inspectQuality } from './quality.mjs';
import { reviewSettings, reviewPrompt, validateReview, codeReviewVersion } from './code-review.mjs';
import { workerProviders, capabilities } from './providers.mjs';
import { runUsage } from './ai-usage.mjs';
import { runTokens, turnAllowance } from './mission-budget.mjs';
import { repository } from './source-repository.mjs';

const keyFor = ticket => 'working-copy:' + ticket.id;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const changed = () => fail('Reconciliation inputs changed. Review the current working copies.', 409);

// Use the unique reviewed chain covering all current candidates. Two
// different tips are a decision, not a race won by the newest timestamp.
export function reconciliationPlan(app, p, t, job) {
  if (
    !p.integration ||
    !p.testProfile?.enabled ||
    p.testProfile.browser?.url ||
    job?.status !== 'paused' ||
    !job.budgetHeld ||
    job.autopilotPaused ||
    job.pauseRequested ||
    job.waitingOn !== 'external' ||
    !job.activeRunId ||
    t.recoveryGroup
  )
    return;
  const { store } = app;
  const worker = store.where('runs', 'ticketId', t.id).findLast(r => !r.reviewOf?.workingCopy && !r.verificationRepair);
  const checkpoint = stoppedBuild(store, p, t, job, worker, true);
  if (!checkpoint) return;
  const all = store.where('tickets', 'projectId', p.id);
  const groups = store
    .all('local_settings')
    .filter(
      s =>
        s.id.startsWith('combined:') &&
        s.projectId === p.id &&
        s.candidate &&
        s.passed &&
        !s.draft &&
        !s.ticketIds.includes(t.id) &&
        s.at > t.workCopy.createdAt &&
        currentGroup(s, p, all)
    );
  const tips = groups.filter(g => groups.every(r => r.ticketIds.every((key, i) => g.ticketIds[i] === key)));
  if (tips.length !== 1) return;
  const group = tips[0],
    members = group.ticketIds;
  if (
    !same(
      candidateMembers(
        app,
        p,
        all.find(a => a.id === members.at(-1)),
        all
      ).map(a => a.id),
      members
    )
  )
    return;
  return {
    ...checkpoint,
    ticketId: t.id,
    revision: t.revision,
    updatedAt: t.updatedAt,
    groupId: group.id,
    fingerprint: group.fingerprint,
    members
  };
}

export function previousCopy(store, plan) {
  return store.all('local_settings').find(r => r.id === 'working-copy:' + plan.ticketId && same(r.plan, plan));
}

export async function combineCopies(p, ticket, leaf, dir, signal) {
  const base = join(dir, 'base'),
    root = join(dir, 'merged');
  await mkdir(root);
  const files = await scanFolder(base);
  const inputs = [];
  for (const [name, t] of [
    ['reviewed', leaf],
    ['ticket', ticket]
  ]) {
    const tree = join(dir, name);
    const changes = changesBetween(files, await scanFolder(tree), true);
    if (
      !changes.length ||
      changes.some(c => c.change === 'deleted' || (c.change === 'modified' && c.baseMode !== c.mode))
    )
      throw fail('A copy is unchanged or needs a deletion or mode review.', 409);
    inputs.push({ ticket: t, tree, changes });
  }
  let resolution;
  await compose({ ...p, path: base }, inputs, root, {
    signal,
    onResolution: r => {
      resolution = r;
    }
  });
  const merged = await scanFolder(root);
  for (const input of inputs) {
    if (!changesBetween(await scanFolder(input.tree), merged).length)
      throw fail('No distinct combined change to verify.', 409);
  }
  return { root, resolution };
}

const count = (checks, kind) =>
  checks.filter(c => c.kind === kind && c.passed).reduce((n, c) => n + (c.tests?.count || 0), 0);

export async function testCopy(
  app,
  project,
  root,
  outputDirectory,
  sourceHash,
  baseline,
  tickets,
  signal,
  current,
  options
) {
  const { report } = await runVerification({
    ...app.verificationOptions,
    ...options,
    project,
    workspace: app.dataDir,
    outputDirectory,
    signal,
    onEvent: () => {}
  });
  if (!report.passed && options.signedDirectory) {
    const failed = report.checks.find(c => !c.passed);
    if (failed?.kind === 'setup' && failed.error === 'Project tests lost coverage. Signing stopped.')
      throw fail(failed.error, 409);
    if (failed?.kind === 'code-signing')
      throw fail('Signing failed. Check the approved identity and entitlements in Edit project.', 409);
    if (failed?.kind === 'native-smoke') throw fail('The signed copy failed its sandboxed native smoke test.', 409);
  }
  const checks = report.checks.map(({ name, kind, passed, tests }) => ({ name, kind, passed, tests }));
  if (
    !report.passed ||
    !checks.some(c => c.kind === 'test' && c.passed && c.tests?.status === 'observed') ||
    count(checks, 'test') < Math.max(count(baseline, 'test'), options.minimumTests ?? 0)
  ) {
    const failed = report.checks.find(c => !c.passed);
    const completed = report.checks.slice(0, report.checks.indexOf(failed));
    const detail = failed?.failure && {
      ...failed.failure,
      step: completed.filter(c => c.kind === 'test' || c.kind === 'build').length,
      completedTests: count(completed, 'test')
    };
    throw Object.assign(
      fail(
        'Reconciled checks incomplete. ' +
          (failed?.name || 'Check test coverage.') +
          (detail ? ' · ' + failureSummary(detail) : ''),
        409
      ),
      { checkFailure: detail }
    );
  }
  current();
  const qa = await inspectQuality(
    app,
    project,
    root,
    outputDirectory,
    sourceHash,
    report,
    signal,
    tickets,
    false,
    false,
    true,
    options.replayRotation
  );
  const passed = qa.rows.filter(r => r.status === 'passed').length;
  if (qa.gaps.length || qa.rows.some(r => r.status === 'failed') || passed < count(baseline, 'independent-qa'))
    throw fail('Independent checks found a regression or lost coverage. Original copies preserved.', 409);
  if (passed)
    checks.push({
      kind: 'independent-qa',
      name: 'Independent regression checks',
      tests: { count: passed },
      passed: true
    });

  return { checks, report, passed, qa };
}
export async function checkWorkingCopy(app, p, plan, signal, current) {
  const { store, sourceControl } = app;
  const ticket = store.get('tickets', plan.ticketId);
  const group = store.get('local_settings', plan.groupId);
  const members = plan.members.map(k => store.get('tickets', k));
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-reconcile-')));
  try {
    current();
    const replay = join(dir, 'replay');
    await mkdir(replay);
    await recheck(app, group, signal, replay);
    const reviewed = await sourceControl.candidate(p, replay);
    const pinned = await sourceControl.reconciliation(p, ticket, plan, { dir, reviewedHash: reviewed.hash });
    const { root, resolution } = await combineCopies(p, ticket, members.at(-1), dir, signal);
    const source = await sourceControl.candidate(p, root);
    const project = { ...p, path: root, permissions: [], signing: null };
    const { checks, report, passed } = await testCopy(
      app,
      project,
      root,
      join(dir, 'results'),
      source.hash,
      group.checks,
      [...members, ticket],
      signal,
      current,
      {}
    );
    const verify = async () => {
      await recheck(app, group, signal);
      if (source.hash !== report.managedSource || !(await sameCandidateFiles(project, report))) throw changed();
      current();
    };
    await verify();
    const bundle = await retainCandidate(app.dataDir, root, p, report);
    await verify();
    const checkpoint = await sourceControl.reconciliation(p, ticket, plan, { pinned, source, current });
    current();
    const message =
      'Reconciled working copy' +
      (bundle ? ' · Build ' + bundle.build : '') +
      ' · ' +
      count(checks, 'test') +
      ' tests and ' +
      passed +
      ' independent checks passed. ';
    return store.put('local_settings', {
      id: keyFor(ticket),
      projectId: p.id,
      plan,
      pinned,
      checkpoint,
      source: source.hash,
      ticketIds: [...plan.members, ticket.id],
      at: now(),
      candidate: true,
      passed: true,
      checks,
      probes: [],
      resolution,
      bundle,
      message: message + 'Independent review pending. Original copies unchanged.'
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function validateCopy(app, receipt) {
  const { store } = app,
    p = store.get('projects', receipt.projectId),
    plan = receipt.plan;
  const t = store.get('tickets', plan.ticketId);
  if (!same(plan, reconciliationPlan(app, p, t, app.queue.current(t.id)))) throw changed();
  await recheck(app, store.get('local_settings', plan.groupId));
  await app.sourceControl.reconciliation(p, t, plan, {
    pinned: receipt.pinned,
    expected: receipt.checkpoint.sha,
    correction: receipt.correction
  });
}

// A single, fresh subscription review of only the delta against the
// reviewed tip. It has no project tools, edit authority or acceptance path.
export async function reviewWorkingCopy(
  app,
  p,
  state,
  receipt,
  controller,
  current,
  subject = undefined,
  earlier = []
) {
  const { store } = app,
    { plan, checkpoint, pinned } = receipt;
  const ticket = store.get('tickets', plan.ticketId);
  const config = reviewSettings(store, p.workspace);
  const provider = workerProviders.find(
    k =>
      capabilities(k).billing === 'subscription' &&
      (config.provider === 'auto' || config.provider === k) &&
      app.allowedProviders(p.workspace).includes(k)
  );
  if (!config.enabled || !provider || receipt.reviewRunId)
    throw fail('Independent subscription review is unavailable.', 409);
  const repo = await repository(app.dataDir, p.id);
  const text = await repo.git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--unified=6',
    receipt.correction?.parent ?? pinned.reviewed,
    checkpoint.sha,
    '--'
  );
  if (!text || text.length > 160000) throw fail('The complete change exceeds the single review limit.', 409);
  const evidence = hostEvidence(store, p, ticket, { copy: receipt });
  const prompt = reviewPrompt({
    ticket: subject ?? ticket,
    earlier,
    change: { attempts: 1, text, truncated: false },
    checks: reviewChecks(JSON.stringify(receipt.checks), evidence),
    canReadProject: false
  });
  const run = {
    id: id(),
    type: 'review',
    missionId: state.runId,
    provider,
    model: '',
    effort: capabilities(provider).reasoningEffort ? 'medium' : 'none',
    ticketId: ticket.id,
    projectId: p.id,
    phaseId: plan.phaseId,
    phaseName: subject ? 'Correction review' : 'Reconciled copy review',
    revision: ticket.revision,
    status: 'running',
    startedAt: now(),
    allowEdits: false,
    benchmarkTextOnly: true,
    fileAccess: { mode: 'read-only' },
    events: [],
    error: '',
    tokenAllowance: subject
      ? Math.min(200000, turnAllowance(state, store.all('runs'), ticket.id, false))
      : Math.min(state.limits.maxTokens, state.limits.ticketTokens, 200000),
    ...(receipt.correction ? { verificationRepair: receipt.correction.key } : {}),
    ...(evidence ? { hostEvidence: evidence } : {}),
    reviewOf: {
      workingCopy: checkpoint.sha,
      base: receipt.correction?.parent ?? pinned.reviewed,
      buildRunIds: [],
      version: codeReviewVersion,
      round: 1 + earlier.length,
      ...(receipt.correction?.previousReview ? { previousReview: receipt.correction.previousReview } : {})
    },
    context: {
      project: { id: p.id, workspace: p.workspace, localWorkers: true },
      ticket: { id: ticket.id, title: ticket.title }
    }
  };
  if (!run.tokenAllowance) throw fail('The remaining budget cannot cover independent review.', 409);
  await validateCopy(app, receipt);
  current();
  const artifactDir = join(app.dataDir, 'runs', run.id);
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  current();
  store.atomic(() => {
    store.put('runs', run);
    store.put('local_settings', {
      ...receipt,
      reviewRunId: run.id,
      message: receipt.message.replace(
        'Independent review pending.',
        'Independent review has no saved verdict. No automatic retry.'
      )
    });
  });
  const { signal } = controller;
  try {
    const raw = await app.providers.get(provider).run({
      run,
      prompt,
      images: [],
      credentials: null,
      artifactDir,
      directory: artifactDir,
      signal,
      onEvent: event => {
        if (signal.aborted) return;
        store.appendRunEvent(run.id, { ...event, at: now() });
        if (
          event.limitReached ||
          (event.type === 'usage' && runTokens(store.get('runs', run.id)) >= run.tokenAllowance)
        )
          controller.abort();
      }
    });
    current();
    const review = validateReview(raw);
    await validateCopy(app, receipt);
    current();
    const saved = store.get('runs', run.id);
    if (!same(evidence, hostEvidence(store, p, ticket, { copy: receipt }))) throw changed();
    const route = verificationRoute(ticket, review, evidence);
    const status = route
      ? 'Evidence still needed'
      : review.verdict !== 'approve'
        ? 'Changes requested'
        : !review.criteria.length || review.criteria.some(c => c.status !== 'met')
          ? 'Evidence still needed'
          : 'Independent review passed';
    const message = receipt.message.replace(
      'Independent review pending.',
      () => status + '. ' + review.summary.slice(0, 480)
    );
    return store.atomic(() => {
      store.put('runs', {
        ...saved,
        status: 'succeeded',
        endedAt: now(),
        usage: runUsage(saved),
        ...(route ? { verificationRoute: route } : {}),
        review,
        result: { outcome: 'completed', summary: review.summary, deliverables: [], questions: [] }
      });
      return store.put('local_settings', {
        ...receipt,
        reviewRunId: run.id,
        reviewStatus: status,
        message,
        ...(route ? { verificationRoute: route } : {}),
        ...(evidence ? { hostEvidence: evidence } : {})
      });
    });
  } catch (error) {
    const saved = store.get('runs', run.id);
    store.put('runs', {
      ...saved,
      usage: runUsage(saved),
      status: signal.aborted ? 'cancelled' : 'failed',
      endedAt: now(),
      error: 'Independent review incomplete. No automatic retry.'
    });
    throw error;
  }
}

// Reconstruct a route for older receipts without rewriting the original review.
// A result can route a check, never confer access or promote a ticket.
/**
 * @returns {{route: {kind:string,owner:string,title:string,next:string,detail?:string,boundary?:boolean}, evidence: ReturnType<typeof hostEvidence>, checked: boolean,
 * prepared?: boolean, signing?: ReturnType<typeof signingPlan>, boundaryOnly?: boolean, testingVersion?: string}|undefined}
 */
export function copyRoute(store, p, t, copy) {
  if (
    !copy?.passed ||
    !copy.reviewRunId ||
    copy.projectId !== p.id ||
    copy.plan?.ticketId !== t.id ||
    copy.plan.revision !== t.revision ||
    t.updatedAt !== copy.plan.updatedAt ||
    !copy.checkpoint?.sha
  )
    return;
  const review = store.where('runs', 'ticketId', t.id).find(r => r.id === copy.reviewRunId);
  if (
    !review ||
    review.status !== 'succeeded' ||
    review.type !== 'review' ||
    review.projectId !== p.id ||
    review.revision !== t.revision ||
    review.phaseId !== copy.plan.phaseId ||
    review.reviewOf?.workingCopy !== copy.checkpoint.sha ||
    !copy.pinned?.reviewed ||
    review.reviewOf.base !== (copy.correction?.parent ?? copy.pinned.reviewed) ||
    (copy.correction && (review.verificationRepair !== copy.correction.key || review.review?.verdict !== 'approve'))
  )
    return;
  const evidence = hostEvidence(store, p, t, { copy });
  const route = verificationRoute(t, review.review, evidence);
  if (!route) return;
  const saved = copy.verification;
  if (
    saved?.reviewRunId === review.id &&
    saved.sha === copy.checkpoint.sha &&
    saved.bundle === copy.bundle?.sha256 &&
    same(saved.evidence, evidence)
  ) {
    const plan = signingPlan(p, t, copy, saved.route);
    if (plan && copy.preparation?.key === plan.key)
      return {
        route: preparedRoute(copy, plan),
        ...(copy.preparation.status === 'passed' ? boundaryDecision(store, p, t, copy) : {}),
        evidence,
        checked: true,
        prepared: copy.preparation.status === 'passed'
      };
    return { route: saved.route, evidence, checked: true, signing: plan };
  }
  return { route, evidence, checked: false };
}

// This is an offline preflight. It only inspects the already tested artifact.
// It never launches the app, signs a new build or consumes an operation.
export async function verifyCopyRoute(app, p, copy, current) {
  const { store } = app,
    t = store.get('tickets', copy.plan.ticketId);
  const selected = copyRoute(store, p, t, copy);
  if (!selected || selected.checked) return copy;
  current();
  const { evidence } = selected;
  let route = selected.route;
  let signature = 'not-applicable';
  if (copy.bundle) {
    const bundle = await candidateBundle(app, p.id, copy.bundle.key);
    const grant = connectorGrant(p, t);
    if (evidence && 'connector' in evidence && evidence.connector && grant && grant.id === t.appConnector.grantId) {
      const identity = bundleIdentity({ path: dirname(bundle) }, basename(bundle));
      if (identity.build !== copy.bundle.build) throw changed();
      try {
        await verifyConnectorSnapshot({ bundle, identity }, grant.appConnector.identitySha1);
        signature = 'matched';
      } catch {
        signature = 'unconfirmed';
      }
      route = {
        ...route,
        detail: [
          route.detail,
          signature === 'matched'
            ? 'The signing identity matches. This separate copy still needs a connector baseline.'
            : 'The retained build did not verify against the approved signing identity.'
        ].join(' ')
      };
    }
    await candidateBundle(app, p.id, copy.bundle.key);
  } else await validateCopy(app, copy);
  current();
  if (!same(copy, store.get('local_settings', copy.id)) || !same(selected, copyRoute(store, p, t, copy)))
    throw changed();
  return store.put('local_settings', {
    ...copy,
    verificationRoute: route,
    reviewStatus: 'Evidence still needed',
    message: routeMessage(route),
    verification: {
      at: now(),
      route,
      evidence,
      signature,
      sha: copy.checkpoint.sha,
      bundle: copy.bundle?.sha256,
      reviewRunId: copy.reviewRunId
    }
  });
}

export async function prepareCandidate(app, p, copy, signal, current) {
  const t = app.store.get('tickets', copy.plan.ticketId);
  const plan = copyRoute(app.store, p, t, copy)?.signing;
  if (!plan) return copy;
  const validate = () => candidateBundle(app, p.id, copy.bundle.key);
  return prepareSignedCopy(app, p, t, copy, plan, signal, current, validate, testCopy);
}

import { readFile } from 'node:fs/promises';
import { workspacePaths, scanFolder } from './ticket-workspace.mjs';
import { outcomeScope } from './mission-budget.mjs';
import { digest } from './blocker-plan.mjs';
import { fail, id, now } from './store.mjs';
import { candidateBundle } from './integration-group.mjs';
import { copyRoute, validateCopy } from './working-reconciliation.mjs';
import { testingPolicy } from './testing-permission.mjs';
import { verificationPhase } from './verification.mjs';
import { dispatchBlockers, verificationStamp } from './autonomy.mjs';
import { reviewUnresolved } from './ticket-state.mjs';

// A pass belongs to a specific signed tree. Neither a route label, an older
// connector result nor a worker's completion claim is sufficient.
export function evidencePlan(store, p, t, c) {
  if (
    !c?.passed ||
    c.adopted ||
    !c.candidate ||
    !c.reviewRunId ||
    t.status !== 'ready' ||
    t.condition !== 'cancelled' ||
    t.liveConfirmation ||
    t.executionBlocker ||
    t.loopGuard ||
    t.qaDefect ||
    t.questions.some(q => !q.answer) ||
    reviewUnresolved(t) ||
    c.hostEvidence?.ownerObservationRequired ||
    c.verification?.evidence?.ownerObservationRequired ||
    c.plan?.updatedAt !== t.updatedAt ||
    c.plan.revision !== t.revision ||
    !c.plan.members?.length ||
    c.plan.members.includes(t.id) ||
    !c.checkpoint?.sha ||
    !c.verification?.at ||
    !c.preparation?.bundle ||
    c.boundary?.status !== 'passed'
  )
    return;
  const phases = t.phases.filter(a => a.status !== 'completed');
  if (
    !phases.length ||
    phases.length > 2 ||
    phases[0].id !== c.plan.phaseId ||
    !/^build$/i.test(phases[0].name.trim()) ||
    phases.some(
      a => a.status !== 'pending' || a.assignment?.provider === 'manual' || a.checksPending || a.reviewPending
    ) ||
    (phases[1] && !verificationPhase(p, phases[1], t))
  )
    return;
  const latest = store
    .where('runs', 'ticketId', t.id)
    .filter(r => r.revision === t.revision)
    .at(-1);
  const review = latest?.review;
  if (
    latest?.id !== c.reviewRunId ||
    latest.reviewOf?.truncated ||
    review?.verdict !== 'approve' ||
    review.findings?.some(f => f.severity === 'blocker') ||
    !review.criteria?.length ||
    !review.criteria.every(a => a.status === 'met' && a.evidence?.trim())
  )
    return;
  const prep = c.preparation,
    checks = prep.checks;
  if (
    !checks?.length ||
    !checks.every(a => a.passed === true) ||
    !['build', 'code-signing', 'native-smoke'].every(kind => checks.some(a => a.kind === kind)) ||
    !checks.some(a => a.kind === 'test' && a.tests?.status === 'observed' && a.tests.count > 0) ||
    p.testProfile?.acceptanceChecks?.some(rule =>
      rule.checks.some(
        name => !checks.some(a => a.kind === 'test' && a.name === name && a.tests?.status === 'observed')
      )
    )
  )
    return;
  const route = copyRoute(store, p, t, c);
  if (!route?.prepared || route.route.kind !== 'testing-result') return;
  const policy = testingPolicy(store, p, t, c);
  if (!policy.eligible || policy.attempted !== 'passed') return;
  const matches = store
    .all('local_settings')
    .filter(
      u =>
        u.id.startsWith('testing-use:') &&
        u.projectId === p.id &&
        u.ticketId === t.id &&
        (u.appHash === prep.appHash || u.build === prep.bundle.build)
    );
  const passed = matches.find(u => u.status === 'passed');
  if (
    !passed ||
    !/^[a-f0-9]{64}$/.test(passed.account) ||
    !passed.version ||
    passed.appHash !== prep.appHash ||
    passed.build !== prep.bundle.build ||
    passed.boundary !== c.boundary.key ||
    !(Date.parse(passed.at) >= Date.parse(c.boundary.at)) ||
    matches.length !== (passed.retryOf ? 2 : 1) ||
    (passed.retryOf &&
      !matches.some(
        u =>
          u.id === passed.retryOf &&
          u.status === 'launching' &&
          !u.account &&
          !u.retryOf &&
          u.boundary === passed.boundary &&
          u.appHash === passed.appHash &&
          u.build === passed.build &&
          u.version !== passed.version
      ))
  )
    return;
  return { key: digest([c, latest, matches]), operation: passed.id, build: passed.build };
}

export async function reconcileEvidence(app, p, c, plan, current, finish) {
  const { store } = app,
    t = store.get('tickets', c.plan.ticketId);
  const guard = () => {
    current();
    const saved = store.get('local_settings', c.id);
    if (
      JSON.stringify(t) !== JSON.stringify(store.get('tickets', t.id)) ||
      evidencePlan(store, p, t, saved)?.key !== plan.key ||
      digest(c) !== digest(saved)
    )
      throw fail('The evidence changed. Review the current ticket.', 409);
  };
  guard();
  // Recheck the retained app, signature, Git ancestry, original copy and
  // combined prerequisite fingerprint without launching the signed app.
  await candidateBundle(app, p.id, c.preparation.bundle.key);
  await validateCopy(app, c);
  guard();
  const runId = id(),
    startedAt = now();
  await app.sourceControl.reconciliation(p, t, c.plan, {
    expected: c.checkpoint.sha,
    pinned: c.pinned,
    correction: c.correction,
    sourceHash: c.source,
    adopt: {
      guard,
      commit: ({ workCopy, backup, sourceCheckpoint, manifest, files }) =>
        store.atomic(() => {
          guard();
          const at = now();
          const message =
            'Build ' +
            plan.build +
            ' passed independent review, local checks and the signed-in check. Ready for your review.';
          const proof = {
            key: plan.key,
            manifest: digest(manifest),
            files: digest(files),
            scope: outcomeScope(p),
            revision: t.revision,
            reviewRunId: c.reviewRunId,
            operation: plan.operation,
            build: plan.build,
            sha: c.checkpoint.sha,
            source: c.source,
            base: c.pinned.reviewed
          };
          const run = {
            id: runId,
            projectId: p.id,
            workspace: t.workspace,
            ticketId: t.id,
            revision: t.revision,
            phaseId: t.phases.at(-1).id,
            type: 'verification',
            provider: 'local',
            status: 'succeeded',
            startedAt,
            endedAt: at,
            sourceCheckpoint,
            evidenceReconciliation: proof,
            context: { ticket: { id: t.id, title: t.title }, project: { id: p.id, workspace: p.workspace } },
            report: { passed: true, checks: c.preparation.checks, summary: message },
            result: { outcome: 'completed', summary: message, deliverables: [], questions: [] }
          };
          store.put('runs', run);
          const next = {
            ...t,
            workCopy,
            status: 'review',
            condition: '',
            updatedAt: at,
            phases: t.phases.map(a =>
              a.status === 'completed' ? a : { ...a, status: 'completed', evidence: message, runId }
            )
          };
          delete next.completion;
          const stamp = verificationStamp(next, store.where('runs', 'ticketId', t.id));
          if (!stamp || stamp.checksRunId !== runId) throw fail('The reviewed checkpoint changed.', 409);
          next.verified = { ...stamp, at };
          const impact = dependencyImpact(store, p, t, next);
          store.put('tickets', next);
          const result = {
            ...c,
            adopted: { ...proof, at, backup, runId, cleared: impact.cleared.length, unlocked: impact.unlocked.length },
            reviewStatus: 'Independent review passed',
            message
          };
          delete result.verificationRoute;
          store.put('local_settings', result);
          finish(result, impact);
        })
    }
  });
}

// A dependent must use the promoted tree, never the preserved original or
// a subsequently edited folder. Check the manifest as well as managed Git.
export async function assertAdopted(app, p, t) {
  const { store } = app,
    c = store.get('local_settings', 'working-copy:' + t.id);
  const stamp = verificationStamp(t, store.where('runs', 'ticketId', t.id));
  if (
    !c.adopted ||
    c.adopted.scope !== outcomeScope(p) ||
    t.status !== 'review' ||
    !stamp ||
    !('evidenceKey' in stamp) ||
    !stamp.evidenceKey ||
    stamp.evidenceKey !== c.adopted.key ||
    stamp.evidenceKey !== t.verified?.evidenceKey ||
    c.adopted.runId !== stamp.checksRunId ||
    c.adopted.sha !== c.checkpoint.sha ||
    c.adopted.source !== c.source ||
    c.plan.members.at(-1) !== t.workCopy.reviewBase ||
    c.plan.revision !== t.revision ||
    t.updatedAt !== c.adopted.at ||
    store.get('local_settings', c.adopted.operation).status !== 'passed'
  )
    throw fail('This reviewed source changed. Check the current evidence.', 409);
  const paths = workspacePaths(app.dataDir, p.id, t.id, p.path);
  if (
    t.workCopy.path !== paths.tree ||
    digest(JSON.parse(await readFile(paths.manifest, 'utf8'))) !== c.adopted.manifest ||
    digest(await scanFolder(paths.tree)) !== c.adopted.files
  )
    throw fail('The reviewed files or base changed. Recheck the copy.', 409);
  await app.sourceControl.assertReviewed(p, [t]);
}

export function dependencyImpact(store, p, t, next) {
  const ticketIds = store.where('tickets', 'projectId', p.id);
  const affected = ticketIds.filter(
    a => a.status !== 'done' && dispatchBlockers(a, ticketIds, p).some(d => d.id === t.id)
  );
  const updated = ticketIds.map(a => (a.id === t.id ? next : a));
  const cleared = affected.filter(a => !dispatchBlockers(a, updated, p).some(d => d.id === t.id));
  const unlocked = cleared.filter(a => dispatchBlockers(a, updated, p).length === 0);
  return { cleared: cleared.map(a => a.id), unlocked: unlocked.map(a => a.id) };
}

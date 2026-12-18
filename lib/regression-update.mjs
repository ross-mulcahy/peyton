import { verifiedForDependents } from './autonomy.mjs';
import { prerequisites } from './planning.mjs';
import { stepHistory } from './unit-defects.mjs';
import { checkAttemptsHold, outcomeScope, workerYielded } from './mission-budget.mjs';

const validHash = value => /^[\da-f]{64}$/.test(value);
const unanimous = (row, state) => row?.states?.length === 3 && row.states.every(x => x === state);
const observation = (qa, id) => qa.replay?.observations?.find(row => row.id === id);

// A failed observation is a lead. Only replay on the pre-edit tree can
// attribute it to the baseline. Missing or unstable observations never qualify.
export function regressionCases(check) {
  const checks = check?.report?.checks;
  if (
    check?.type !== 'verification' ||
    check.status !== 'failed' ||
    check.report?.passed !== false ||
    !validHash(check.report.managedSource) ||
    !Array.isArray(checks) ||
    !checks.some(c => c.kind === 'test' && c.passed && c.tests?.status === 'observed' && c.tests.count > 0)
  )
    return;
  const qa = checks.at(-1);
  if (
    qa?.kind !== 'independent-qa' ||
    qa.passed !== false ||
    checks.slice(0, -1).some(c => !c.passed) ||
    !validHash(qa.replay?.seed) ||
    !/^[a-f0-9]{32}$/.test(qa.replay.rotation)
  )
    return;
  // Older receipts kept the required IDs only in the host-generated summary.
  const prefix = 'Independent regression checks missing or failing: ';
  const gaps = qa.gaps ?? (qa.error?.startsWith(prefix) ? qa.error.slice(prefix.length).split(', ') : []);
  if (
    !Array.isArray(gaps) ||
    !gaps.length ||
    gaps.length > 32 ||
    gaps.some(id => !/^[\w.-]{1,120}$/.test(id) || !unanimous(observation(qa, id), 'failed'))
  )
    return;
  return { gaps, seed: qa.replay.seed, rotation: qa.replay.rotation };
}

export function inheritedCases(expected, replay) {
  return (
    replay?.seed === expected.seed &&
    replay.rotation === expected.rotation &&
    expected.gaps.every(id =>
      unanimous(
        replay.observations?.find(row => row.id === id),
        'failed'
      )
    )
  );
}

export function reviewedFix(store, project, target, expected) {
  const tickets = store.where('tickets', 'projectId', project.id);
  const runs = new Map(store.where('runs', 'projectId', project.id).map(r => [r.id, r]));
  const candidates = [];
  for (const t of tickets) {
    const stamp = t.verified;
    if (
      t.id === target.id ||
      t.workspace !== target.workspace ||
      !stamp ||
      !verifiedForDependents(t) ||
      stamp.followUps ||
      t.workCopy?.status !== 'active' ||
      t.workCopy.folder !== project.path
    )
      continue;
    const build = runs.get(stamp.buildRunId),
      proof = runs.get(stamp.checksRunId),
      review = runs.get(stamp.reviewRunId);
    if (
      ![build, proof, review].every(r => r?.ticketId === t.id && r.revision === t.revision) ||
      build.type !== 'execute' ||
      (build.status !== 'succeeded' && !workerYielded(build)) ||
      build.testIntegrity?.passed === false ||
      build.sourceCheckpoint?.branch !== 'peyton/PT-' + t.id ||
      !/^[a-f0-9]{40}$/.test(build.sourceCheckpoint.sha) ||
      proof.type !== 'verification' ||
      proof.status !== 'succeeded' ||
      !proof.report?.passed ||
      !validHash(proof.report.managedSource) ||
      proof.postBuild?.buildRunId !== build.id ||
      review.type !== 'review' ||
      review.status !== 'succeeded' ||
      review.review?.verdict !== 'approve' ||
      review.reviewOf?.truncated ||
      !review.reviewOf?.buildRunIds?.includes(build.id)
    )
      continue;
    const qa = proof.report.checks?.find(c => c.kind === 'independent-qa' && c.passed);
    if (
      qa?.replay?.seed !== expected.seed ||
      expected.gaps.some(id => !qa.cases?.includes(id) || !unanimous(observation(qa, id), 'passed'))
    )
      continue;
    const ancestors = new Set(),
      pending = [...prerequisites(t)];
    while (pending.length) {
      const id = pending.pop();
      if (ancestors.has(id)) continue;
      ancestors.add(id);
      const parent = tickets.find(row => row.id === id);
      if (parent) pending.push(...prerequisites(parent));
    }
    if (!ancestors.has(target.id) && !ancestors.has(t.id)) candidates.push({ t, ancestors, proof, build });
  }
  // Prefer a verified descendant covering every matching fix. Incomparable
  // candidates require a decision, regardless of modification time.
  const tips = candidates.filter(c => candidates.every(other => other === c || c.ancestors.has(other.t.id)));
  if (tips.length !== 1) return;
  const { t, proof, build } = tips[0];
  return {
    ticketId: t.id,
    revision: t.revision,
    sha: build.sourceCheckpoint.sha,
    hash: proof.report.managedSource,
    checkId: proof.id,
    reviewId: t.verified.reviewRunId
  };
}

export function regressionPlan(store, p, t, job, mission, starting = false) {
  if (
    !p.integration ||
    p.autonomy !== 'L4' ||
    p.isolation !== 'ticket' ||
    !p.testProfile?.enabled ||
    p.testProfile.browser?.url ||
    !mission?.offlineRecovery ||
    !job ||
    mission.level !== 'L4' ||
    mission.ownerStopped ||
    mission.status !== (starting ? 'stopped' : 'running') ||
    !mission.limits?.localWorkers ||
    !mission.limits.subscriptionOnly ||
    mission.ticketIds?.length !== 1 ||
    mission.ticketIds[0] !== t.id ||
    job.missionId !== mission.runId ||
    mission.scope !== outcomeScope(p) ||
    job.pauseRequested ||
    job.manualPause ||
    job.accessMode !== 'inherit' ||
    job.mode !== 'continue' ||
    t.condition !== 'checks_failed' ||
    t.status !== 'ready' ||
    t.workCopy?.status !== 'active' ||
    t.workCopy.reviewBase ||
    t.appConnector ||
    t.liveConfirmation ||
    t.executionBlocker ||
    t.riskFirst ||
    t.recoveryGroup ||
    t.loopGuard ||
    t.questions.some(q => !q.answer)
  )
    return;
  const phase = t.phases.find(p => p.status !== 'completed');
  const history = store.where('runs', 'ticketId', t.id);
  const steps = stepHistory(history),
    check = steps.at(-1),
    build = steps.at(-2);
  if (
    !phase ||
    !build?.unit ||
    !build.allowEdits ||
    build.type !== 'execute' ||
    build.regressionUpdate ||
    !build.context?.project?.localWorkers ||
    build.context.project.path !== t.workCopy.path ||
    build.context.ticket?.acceptance !== t.acceptance ||
    build.context.ticket?.requirements !== t.requirements ||
    !build.sourceCheckpoint?.changed ||
    build.testIntegrity?.passed === false ||
    build.failureKind ||
    (build.status !== 'succeeded' && !workerYielded(build)) ||
    ![build, check].every(
      r =>
        r.missionId === mission.runId &&
        r.queueId === job.id &&
        r.ticketId === t.id &&
        r.phaseId === phase.id &&
        r.projectId === p.id &&
        r.revision === t.revision
    ) ||
    check.id !== job.activeRunId ||
    check.postBuild?.buildRunId !== build.id ||
    check.postBuild.checkpoint?.runId !== build.id ||
    check.postBuild.checkpoint.phaseId !== phase.id ||
    check.postBuild.checkpoint.sha !== build.sourceCheckpoint.sha ||
    history.some(r => r.regressionUpdate?.checkId === check.id)
  )
    return;
  if (
    starting &&
    (job.status !== 'paused' ||
      job.waitingOn !== 'owner' ||
      !(phase.checkFailures > 2) ||
      job.reason !== checkAttemptsHold(phase))
  )
    return;
  const evidence = regressionCases(check);
  if (!evidence) return;
  const fix = reviewedFix(store, p, t, evidence);
  if (!fix) return;
  return {
    runId: check.id,
    sha: build.sourceCheckpoint.sha,
    phaseId: phase.id,
    regressionUpdate: {
      checkId: check.id,
      buildId: build.id,
      source: check.report.managedSource,
      ...evidence,
      fix
    }
  };
}

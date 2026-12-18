import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fail, now } from './store.mjs';
import { repository, collectSource } from './source-repository.mjs';
import { materialize } from './source-control.mjs';
import { reviewedFix, inheritedCases, regressionCases } from './regression-update.mjs';
import { checkpointChange, stageCheckpoint } from './checkpoint-review.mjs';
import { inspectQuality } from './quality.mjs';
import { combineCopies, testCopy } from './working-reconciliation.mjs';
import { sameCandidateFiles } from './verification.mjs';
import { missionBudgetAllows, outcomeScope } from './mission-budget.mjs';
import { assessTestChanges, isTestFile } from './test-integrity.mjs';
import { measureUnit } from './implementation-unit.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const changed = () => fail('The mission, saved failure or reviewed fix changed. Check the current evidence.', 409);

function preserveTests(original, source) {
  const tests = [];
  for (const [path, file] of original.files) {
    if (isTestFile(path)) tests.push({ path, before: file.bytes, after: source.files.get(path)?.bytes });
  }
  if (!assessTestChanges(tests).passed)
    throw fail('The combined copy weakens an existing test. Original copies preserved.', 409);
}

export async function applyRegressionUpdate(app, run, ticket, phase, update, signal) {
  const { store, dataDir, sourceControl } = app;
  const p = store.get('projects', ticket.projectId),
    leaf = store.get('tickets', update.fix.ticketId);
  const prior = store.get('runs', update.buildId),
    check = store.get('runs', update.checkId),
    proof = store.get('runs', update.fix.checkId);
  const guard = () => {
    signal.throwIfAborted();
    const m = app.autopilot.status(p.id),
      j = store.get('queue', run.queueId);
    if (
      app.closing ||
      app.queue.preferences().paused ||
      m?.status !== 'running' ||
      m.level !== 'L4' ||
      !m.offlineRecovery ||
      !m.limits?.localWorkers ||
      !m.limits.subscriptionOnly ||
      !same(m.ticketIds, [ticket.id]) ||
      m.runId !== run.missionId ||
      m.scope !== outcomeScope(p) ||
      !missionBudgetAllows(m, store.all('runs')) ||
      j.status !== 'running' ||
      j.activeRunId !== run.id ||
      j.missionId !== m.runId ||
      j.pauseRequested ||
      !same(store.get('tickets', ticket.id), ticket) ||
      !same(store.get('projects', p.id), p) ||
      !same(store.get('tickets', leaf.id), leaf) ||
      !same(reviewedFix(store, p, ticket, update), update.fix)
    )
      throw changed();
  };
  guard();
  if (
    !same(regressionCases(check), { gaps: update.gaps, seed: update.seed, rotation: update.rotation }) ||
    check.postBuild.buildRunId !== prior.id ||
    check.report.managedSource !== update.source ||
    !prior.unit ||
    phase.checksPending.runId !== prior.id ||
    !same(phase.checksPending.checkpoint.regressionUpdate, update)
  )
    throw changed();
  const current = await checkpointChange(app, ticket, phase.checksPending.checkpoint);
  // A donor's extra tests must never earn progress for this step.
  if (
    !measureUnit(prior, { ...check.report, passed: true, checks: check.report.checks.slice(0, -1) }, current.stepFiles)
  )
    throw fail('The original step needs its own executable coverage before reconciliation.', 409);
  const plan = { sha: prior.sourceCheckpoint.sha, members: [leaf.id] };
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-regression-')));
  try {
    await sourceControl.assertReviewed(p, [leaf]);
    const pinned = await sourceControl.reconciliation(p, ticket, plan, { dir, reviewedHash: update.fix.hash });
    const original = await collectSource(join(dir, 'ticket'), dataDir);
    if (original.hash !== update.source || pinned.reviewed !== update.fix.sha) throw changed();
    const starting = join(dir, 'starting');
    await mkdir(starting);
    await materialize(await repository(dataDir, p.id), current.startingSha, starting);
    guard();
    const offline = { ...p, permissions: [], signing: null };
    const qa = await inspectQuality(
      app,
      { ...offline, path: starting },
      starting,
      dir,
      current.startingSha,
      { checks: [] },
      signal,
      [ticket],
      false,
      false,
      true,
      update.rotation
    );
    if (!inheritedCases(update, qa.replay))
      throw fail('The original baseline did not reproduce every failure consistently. The draft is unchanged.', 409);
    guard();
    const { root } = await combineCopies(p, ticket, leaf, dir, signal);
    const source = await collectSource(root, dataDir);
    preserveTests(original, source);
    preserveTests(await collectSource(join(dir, 'reviewed'), dataDir), source);
    const project = { ...offline, path: root };
    const minimumTests = proof.report.checks.reduce((n, c) => n + (c.kind === 'test' ? c.tests?.count || 0 : 0), 0);
    const {
      checks,
      report,
      qa: combined
    } = await testCopy(
      app,
      project,
      root,
      join(dir, 'results'),
      source.hash,
      check.report.checks,
      [leaf, ticket],
      signal,
      guard,
      { minimumTests, replayRotation: update.rotation }
    );
    const passed = new Set(combined.rows.filter(r => r.status === 'passed').map(r => r.id));
    const required = [
      ...update.gaps,
      ...[check, proof].flatMap(r => r.report.checks.find(c => c.kind === 'independent-qa').cases ?? [])
    ];
    if (
      combined.replay?.rotation !== update.rotation ||
      combined.replay.seed !== update.seed ||
      required.some(id => !passed.has(id))
    )
      throw fail('The combined copy lost independent coverage. Original copies preserved.', 409);
    if (report.managedSource !== source.hash || !(await sameCandidateFiles(project, report))) throw changed();
    guard();
    await sourceControl.reconciliation(p, ticket, plan, {
      pinned,
      source,
      runId: run.id,
      inherited: leaf,
      reviewedHash: update.fix.hash,
      adopt: {
        guard,
        commit: ({ workCopy, backup, sourceCheckpoint }) =>
          store.atomic(() => {
            guard();
            const next = { ...ticket, workCopy };
            store.put('runs', {
              ...store.get('runs', run.id),
              status: 'succeeded',
              endedAt: now(),
              regressionUpdate: {
                ...update,
                baseline: current.startingSha,
                adopted: true,
                backup,
                checks,
                stepFiles: current.stepFiles
              },
              sourceCheckpoint,
              unit: { ...prior.unit, parentId: prior.id, sha: plan.sha },
              buildSteps: prior.buildSteps,
              context: {
                ...run.context,
                project: { ...run.context.project, localWorkers: true, permissions: [] },
                ticket: next
              },
              result: {
                outcome: 'completed',
                summary:
                  'Reproduced ' +
                  update.gaps.join(', ') +
                  ' on the original baseline. The reviewed fix from ' +
                  leaf.title +
                  ' passed combined checks. Rechecking the updated draft.',
                questions: [],
                deliverables: []
              }
            });
            stageCheckpoint(store, next, store.get('queue', run.queueId), {
              runId: run.id,
              sha: sourceCheckpoint.sha,
              phaseId: phase.id
            });
          })
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

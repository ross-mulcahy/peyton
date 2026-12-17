import { nativeCompletion } from './native-checks.mjs';
import { manualCriteria, needsBuildPair } from '../public/blocker-guidance.js';
import { prepareComparison, reportedPair } from './build-comparison.mjs';
import {
  collectEvidence,
  digest,
  factLabels,
  investigate,
  planEvidence,
  rankedBlockers,
  requests
} from './blocker-plan.mjs';
import { recoveryTools } from './recovery-tools.mjs';
import { now } from './store.mjs';
import { workspacePaths } from './ticket-workspace.mjs';
import { missionBudgetAllows } from './mission-budget.mjs';

const memoryKey = workspace => 'recovery-methods:' + workspace;
function methods(store, workspace) {
  return store.all('local_settings').find(r => r.id === memoryKey(workspace))?.methods ?? [];
}
function available(app, project, plan, signal) {
  const ticket = app.store.get('tickets', plan.ticketId);
  const { tools, stable, spec } = recoveryTools(app, project, ticket, plan, signal);
  const learned = methods(app.store, project.workspace)
    .filter(m => m.goals === plan.needs.join('+'))
    .map(m => m.method);
  return { tools, stable, learned, ticket, spec };
}
export function recoveryPreview(app, project) {
  return rankedBlockers(app, project).map(plan => {
    const { tools, learned, spec } = available(app, project, plan, null);
    const goals = ['snapshot', ...plan.needs];
    const { steps, missing } = planEvidence(goals, tools, learned);
    return {
      ...plan,
      automated:
        plan.needs.some(f => ['transition', 'audit'].includes(f)) || steps.some(t => t.proves === 'investigation'),
      checks: steps.map(s => factLabels[s.proves]),
      requests: missing.map(m => requests[m]),
      key: digest([plan.key, steps.map(s => s.id), missing, spec])
    };
  });
}

export async function recover(app, project, mission, signal) {
  const { store, queue } = app;
  const plan = mission.recovery;
  const { tools, stable, learned, ticket, spec } = available(app, project, plan, signal);
  const job = queue.current(ticket.id);
  const stamp = digest([project, ticket, job]);
  const assertCurrent = () => {
    const current = app.autopilot.status(project.id);
    if (
      signal.aborted ||
      app.closing ||
      app.maintenance ||
      queue.preferences().paused ||
      current?.status !== 'running' ||
      current.runId !== mission.runId ||
      !missionBudgetAllows(current, store.all('runs')) ||
      stamp !==
        digest([store.get('projects', project.id), store.get('tickets', ticket.id), queue.current(ticket.id)]) ||
      !investigate(app, project, ticket, store.all('tickets')) ||
      ticket.workCopy.path !== workspacePaths(app.dataDir, project.id, ticket.id, project.path).tree
    )
      throw Error('Recovery scope changed.');
  };
  const check = async () => {
    assertCurrent();
    if (!(await stable())) throw Error('Recovery evidence changed.');
    assertCurrent();
  };
  const result = await collectEvidence(plan.needs, tools, learned, check);
  const proved = result.attempts.filter(a => a.status === 'passed');
  const missing = result.outstanding.filter(
    f => !tools.some(t => t.proves === f) || result.attempts.some(a => a.fact === f)
  );
  const next = missing.map(f =>
    result.attempts.some(a => a.fact === f && a.status === 'failed')
      ? 'Check failed · ' + factLabels[f] + '. Inspect the result before retrying.'
      : requests[f]
  );
  const evidenceOnly = plan.needs.some(f => ['recording', 'interaction'].includes(f));
  let pair,
    comparisonReady = true,
    reported = false;
  if (
    plan.human &&
    plan.needs.includes('transition') &&
    needsBuildPair(ticket.acceptance) &&
    project.testProfile?.native &&
    project.signing?.status === 'approved'
  ) {
    await check();
    try {
      pair = await prepareComparison(app, project, ticket, {
        guard: assertCurrent,
        signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]),
        reuse: true
      });
      reported = manualCriteria(ticket.acceptance).every(line => needsBuildPair(line)) && !!reportedPair(pair, ticket);
    } catch (error) {
      assertCurrent();
      comparisonReady = false;
      next.push(
        error.status
          ? error.message
          : 'Peyton could not prepare both signed apps. Check the build and signing settings.'
      );
    }
  }
  const resolved = result.passed && !evidenceOnly && comparisonReady;
  const human = plan.human && !reported;
  const summary = resolved && reported && spec ? nativeCompletion(project, ticket, spec, pair, proved) : undefined;
  const reason = summary
    ? 'Automated verification complete. Ready for review.'
    : resolved
      ? human
        ? 'Local evidence passed. A live owner observation is still required.'
        : 'Local evidence passed. Resume the pending phase for independent assessment.'
      : result.passed && comparisonReady
        ? 'Evidence collected. Review the observations before continuing.'
        : next.join(' ') || 'The evidence plan is incomplete.';
  const receipt = {
    ...plan,
    ...result,
    human,
    ...(summary ? { phaseCompleted: true, summary } : {}),
    resolved,
    reason,
    requests: next,
    completedAt: now(),
    missionId: mission.runId
  };
  await check();
  store.atomic(() => {
    assertCurrent();
    if (summary && digest(pair) !== digest(store.get('local_settings', 'comparison:' + ticket.id)))
      throw Error('Comparison changed.');
    // Shared knowledge contains only method identifiers, never evidence, file
    // names, project details, privileges, or reusable approvals.
    if (result.passed) {
      const goals = plan.needs.join('+');
      const updated = proved.map(a => ({ goals, method: a.id }));
      store.put('local_settings', {
        id: memoryKey(project.workspace),
        methods: [...updated, ...methods(store, project.workspace).filter(m => m.goals !== goals)].slice(0, 40)
      });
    }
    store.put('local_settings', {
      id: 'recovery-evidence:' + mission.runId,
      projectId: project.id,
      ticketId: ticket.id,
      receipt
    });
    if (resolved) {
      const nextTicket = {
        ...ticket,
        condition: '',
        status: summary ? 'review' : 'ready',
        ...(summary
          ? {
              phases: ticket.phases.map(p =>
                p.id === ticket.executionBlocker.phaseId ? { ...p, status: 'completed', evidence: summary } : p
              )
            }
          : {}),
        updatedAt: now(),
        recoveryReceipt: {
          missionId: mission.runId,
          revision: ticket.revision,
          phaseId: ticket.executionBlocker.phaseId,
          ...(summary ? { summary } : {}),
          previousBlocker: ticket.executionBlocker,
          runId: proved.find(a => a.fact === 'snapshot').evidence.runId
        }
      };
      delete nextTicket.executionBlocker;
      store.put('tickets', nextTicket);
      store.put('queue', {
        ...job,
        status: summary ? 'completed' : 'paused',
        ...(summary ? { approval: null, activeRunId: null } : {}),
        reason,
        waitingOn: summary ? null : human ? 'owner' : 'external',
        updatedAt: now()
      });
    }
  });
  return receipt;
}

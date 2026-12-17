import { createHash } from 'node:crypto';
import { unblockedBy } from '../public/next-step.js';
import { nativeRequest } from './native-recovery.mjs';
import { activeSigning } from './code-signing.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { dispatchBlockers } from './autonomy.mjs';
import { planChangedReason, planSignature } from './queue.mjs';
import { connectorBlocksWork } from './app-connector.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Text can request facts. It cannot provide a program, grant access, or attest to a result.
export function evidenceNeeds(blocker) {
  const text = [blocker.reason, blocker.nextAction].join(' ');
  const request = nativeRequest(blocker);
  const needs = [];
  if (/\bcross[ -]build|\bsuccessive builds?|\bsuccessor build/i.test(text) && !request.recording)
    needs.push('transition');
  if (/\b(?:audit|scan)\b/i.test(text) && /\b(?:credential|redacted|secret|preferences|logs)\b/i.test(text))
    needs.push('audit');
  if (request.recording) needs.push('recording');
  else if (request.desktop) needs.push('interaction');
  if (!needs.length) needs.push('investigation');
  return needs;
}

export const factLabels = {
  snapshot: 'Match the isolated source and build to the last passing verification',
  signature: 'Check the signing approval against that verification',
  transition: 'Compare successive signed builds and the negative control in a disposable copy',
  audit: 'Check the approved locations and retain only redacted audit counts',
  recording: 'Collect the required interaction recordings',
  interaction: 'Verify the required interaction',
  investigation: 'Compare the registered observations with their approved expected values'
};
export const requests = {
  snapshot: 'A current passing check for this exact source and build is required.',
  signature: 'Confirm signing for this project and verify the current signed candidate.',
  transition: 'Provide a reviewed, one-use signed comparison with a disposable fixture and a denied control.',
  audit: 'Provide a one-use, read-only audit for the required locations with counts only.',
  recording: 'Use the recording review to check the required versions.',
  interaction: 'Configure local interaction steps for this app.',
  investigation: 'Register a check with a verifiable result for this missing capability.'
};

export function investigate(app, project, ticket, tickets) {
  const b = ticket.executionBlocker,
    phase = ticket.phases.find(p => p.status !== 'completed');
  const job = app.queue.current(ticket.id);
  if (
    project.autonomy !== 'L4' ||
    !project.testProfile?.enabled ||
    !project.testProfile.sources?.length ||
    (project.testProfile.ticketIds?.length && !project.testProfile.ticketIds.includes(ticket.id)) ||
    project.isolation !== 'ticket' ||
    ticket.status === 'done' ||
    ticket.deletedAt ||
    b?.owner !== 'peyton' ||
    b.kind !== 'capability_unavailable' ||
    !b.runId ||
    !phase ||
    b.phaseId !== phase.id ||
    b.revision !== ticket.revision ||
    phase.assignment?.provider === 'manual' ||
    phase.reviewPending ||
    phase.checksPending ||
    ticket.loopGuard ||
    ticket.condition !== 'blocked' ||
    ticket.questions.some(q => !q.answer) ||
    reviewUnresolved(ticket) ||
    ticket.liveConfirmation ||
    ticket.appConnector ||
    connectorBlocksWork(project, ticket) ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    ticket.workCopy?.status !== 'active' ||
    ticket.workCopy.folder !== project.path ||
    !ticket.workCopy.path ||
    ticket.workCopy.path === project.path ||
    job?.status !== 'paused' ||
    job.manualPause ||
    job.pauseRequested ||
    job.appConnectorOnly ||
    job.mode !== 'continue' ||
    job.accessMode !== 'inherit' ||
    !(job.waitingOn === 'external' || job.waitingOn === 'failure' || job.reason === planChangedReason) ||
    dispatchBlockers(ticket, tickets, project).length
  )
    return null;
  const history = app.store.where('runs', 'ticketId', ticket.id);
  const origin = history.find(r => r.id === b.runId);
  if (!origin || origin.projectId !== project.id || origin.revision !== ticket.revision || origin.phaseId !== phase.id)
    return null;
  const needs = evidenceNeeds(b);
  const impact = unblockedBy(
    ticket,
    tickets.filter(t => t.projectId === project.id)
  ).length;
  const key = digest([
    project.id,
    ticket.updatedAt,
    project.updatedAt,
    planSignature(ticket, project),
    project.signing,
    ticket.workCopy.path,
    b,
    job.updatedAt
  ]);
  const attempts = history.filter(r => r.revision === ticket.revision && r.type === 'verification');
  const latest = attempts.at(-1);
  const human = /\b(?:live use|owner (?:must|confirms?|observes?)|manual confirmation|in person)\b/i.test(
    ticket.acceptance
  );
  return {
    key,
    ticketId: ticket.id,
    title: ticket.title,
    impact,
    needs,
    human,
    sourceRunId: b.runId,
    attempts: attempts.length,
    prior: latest?.status ?? 'none',
    signing: Boolean(activeSigning(project)),
    reason: b.reason.slice(0, 600),
    priorBuild: latest?.report?.checks?.find(c => c.nativeBuild)?.nativeBuild ?? ''
  };
}

export function rankedBlockers(app, project) {
  if (project.autonomy !== 'L4' || !app.store.where) return [];
  const tickets = app.store.all('tickets');
  return tickets
    .filter(t => t.projectId === project.id && t.executionBlocker)
    .map(t => investigate(app, project, t, tickets))
    .filter(Boolean)
    .sort((a, b) => b.impact - a.impact || a.ticketId.localeCompare(b.ticketId));
}

// Backward chain from outstanding evidence to available actions. Keep an
// independent branch runnable if a sibling is missing. Memory only breaks ties.
export function planEvidence(goals, tools, learned = [], proved = new Set(), tried = new Set()) {
  const steps = [],
    missing = new Set(),
    known = new Set(proved);
  const visit = (fact, ancestors) => {
    if (known.has(fact)) return true;
    if (ancestors.has(fact) || ancestors.size >= 8) return false;
    const path = new Set([...ancestors, fact]);
    const choices = tools
      .filter(t => t.proves === fact && !tried.has(t.id))
      .sort((a, b) => Number(learned.includes(b.id)) - Number(learned.includes(a.id)));
    for (const tool of choices) {
      const checkpoint = steps.length;
      const previousMissing = new Set(missing);
      if (tool.requires.every(dep => visit(dep, path))) {
        steps.push(tool);
        known.add(fact);
        return true;
      }
      for (const discarded of steps.splice(checkpoint)) known.delete(discarded.proves);
      if (tool !== choices.at(-1)) {
        missing.clear();
        for (const m of previousMissing) missing.add(m);
      }
    }
    missing.add(fact);
    return false;
  };
  for (const goal of goals) visit(goal, new Set());
  return { steps, missing: [...missing].filter(f => !known.has(f)) };
}

export async function collectEvidence(needs, tools, learned, check) {
  const proved = new Set(),
    tried = new Set(),
    attempts = [],
    failed = new Set();
  const goals = ['snapshot', ...needs];
  // A negative observation is final. Only an unavailable tool permits a fallback.
  for (let n = 0; n < 8; n++) {
    const { steps } = planEvidence(goals, tools, learned, proved, tried);
    const tool = steps.find(t => !failed.has(t.proves) && t.requires.every(f => proved.has(f)));
    if (!tool) break;
    await check();
    tried.add(tool.id);
    let result;
    try {
      result = await tool.run();
    } catch {
      result = { status: 'failed' };
    }
    await check();
    const status = ['passed', 'unavailable'].includes(result?.status) ? result.status : 'failed';
    if (status === 'passed') proved.add(tool.proves);
    if (status === 'failed') failed.add(tool.proves);
    attempts.push({
      id: tool.id,
      fact: tool.proves,
      status,
      ...(status === 'passed' ? { evidence: result.evidence } : {})
    });
  }
  const outstanding = goals.filter(f => !proved.has(f));
  return { attempts, outstanding, passed: !outstanding.length };
}

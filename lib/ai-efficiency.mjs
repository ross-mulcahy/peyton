import { fail } from './store.mjs';
import { createHash } from 'node:crypto';
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const efficiencyVersion = 'bounded-context-v1';
const clip = (v, n) =>
  typeof v === 'string' && v.length > n ? v.slice(0, n) + '\n[Excerpt; full evidence remains in run history.]' : v;
export function compactContext(context, type) {
  const c = structuredClone(context),
    decision = type === 'decision';
  const omitted = [];
  const originalBytes = Buffer.byteLength(JSON.stringify(context));
  const t = c.ticket;
  if (t) {
    const newestAnswered = (t.questions ?? [])
      .filter(q => q.answer)
      .slice(-2)
      .map(q => q.id);
    t.questions = (t.questions ?? []).map(q => ({
      id: q.id,
      question: !q.answer ? q.question : clip(q.question, 2000),
      answer: newestAnswered.includes(q.id) ? q.answer : clip(q.answer, decision ? 3000 : 2000),
      answerOrigin: q.answerOrigin,
      answeredAt: q.answeredAt
    }));
    const pending = t.questions.filter(q => !q.answer),
      answered = t.questions.filter(q => q.answer);
    t.questions = [...answered.slice(-8), ...pending];
    const notes = t.notes ?? [];
    t.notes = notes
      .slice(-8)
      .map(n => ({ id: n.id, text: notes.slice(-2).includes(n) ? n.text : clip(n.text, 2500), source: n.source }));
    t.phases = (t.phases ?? []).map(p => ({ ...p, evidence: clip(p.evidence, 1000) }));
    if (decision) {
      delete t.baseline;
      t.changeLog = (t.changeLog ?? []).slice(-2).map(e => ({ ...e, previousText: clip(e.previousText, 500) }));
    }
    if (t.liveConfirmation)
      t.liveConfirmation = { ...t.liveConfirmation, history: t.liveConfirmation.history?.slice(-2) };
  }
  const focused = type === 'execute' && !!t?.completion?.repair;
  c.previousRuns = (c.previousRuns ?? [])
    .filter(r => !t || r.revision === t.revision)
    .slice(focused ? -1 : decision ? -2 : -3)
    .map(r => ({
      id: r.id,
      phase: r.phase,
      revision: r.revision,
      result: {
        outcome: r.result?.outcome,
        summary: clip(r.result?.summary, decision ? 1600 : 2400),
        deliverables: r.result?.deliverables?.slice(0, 6).map(x => clip(x, 600)),
        blocker: r.result?.blocker,
        questions: r.result?.questions?.map(q => clip(q, 600))
      },
      verification: r.verification
    }));
  c.acceptedPrerequisites = (c.acceptedPrerequisites ?? []).map(d => ({
    id: d.id,
    title: d.title,
    status: d.status,
    acceptance: clip(d.acceptance, 2000),
    phases: d.phases?.map(p => ({ name: p.name, evidence: clip(p.evidence, 800) }))
  }));
  if (c.sharedProjectKnowledge) {
    c.sharedProjectKnowledge.items = c.sharedProjectKnowledge.items.slice(0, focused ? 3 : decision ? 6 : 8);
  }
  // Scope and acceptance are always kept verbatim. Bound ancillary context by UTF-8 bytes.
  if (c.currentPhase) c.currentPhase = { ...c.currentPhase, evidence: clip(c.currentPhase.evidence, 1000) };
  const protectedContext = {
    project: c.project,
    ticket: t
      ? {
          id: t.id,
          title: t.title,
          requirements: t.requirements,
          acceptance: t.acceptance,
          ...(t.completion ? { completion: t.completion, hostChecks: t.hostChecks } : {}),
          ...(t.riskFirst ? { riskFirst: t.riskFirst } : {}),
          questions: t.questions.filter(
            q =>
              !q.answer ||
              t.questions
                .filter(q => q.answer)
                .slice(-2)
                .includes(q)
          ),
          notes: t.notes.slice(-2),
          changeLog: t.changeLog,
          liveConfirmation: t.liveConfirmation,
          executionBlocker: t.executionBlocker
        }
      : null,
    request: c.request
  };
  const protectedBytes = Buffer.byteLength(JSON.stringify(protectedContext));
  if (protectedBytes > 256000)
    throw fail(
      'Project instructions and current decisions exceed the safe context budget. Shorten the project context before starting; no AI call was made.',
      409
    );
  const budget = protectedBytes + (decision ? 12000 : type === 'scope' ? 16000 : 24000);
  for (const key of ['previousRuns', 'acceptedPrerequisites'])
    while (Buffer.byteLength(JSON.stringify(c)) > budget && c[key]?.length) {
      c[key].shift();
      omitted.push(key);
    }
  while (Buffer.byteLength(JSON.stringify(c)) > budget && c.sharedProjectKnowledge?.items?.length) {
    c.sharedProjectKnowledge.items.pop();
    omitted.push('sharedProjectKnowledge');
  }
  if (Buffer.byteLength(JSON.stringify(c)) > budget && t) {
    while (t.notes.length > 2 && Buffer.byteLength(JSON.stringify(c)) > budget) {
      t.notes.shift();
      omitted.push('older notes');
    }
    while (t.questions.filter(q => q.answer).length > 2 && Buffer.byteLength(JSON.stringify(c)) > budget) {
      t.questions.splice(
        t.questions.findIndex(q => q.answer),
        1
      );
      omitted.push('older answered questions');
    }
  }
  c.contextPolicy = {
    version: efficiencyVersion,
    protectedBytes,
    contextBudgetBytes: budget,
    originalContextBytes: originalBytes,
    omittedSections: [...new Set(omitted)],
    fullEvidence: 'Saved run and ticket history; retrieve narrowly if required.',
    requirementsAndAcceptance: 'Verbatim; never shortened.'
  };
  if (Buffer.byteLength(JSON.stringify(c)) > budget + 1000)
    throw fail(
      'The active project context is too large for this phase. Reduce old decisions or notes before retrying; no AI call was made.',
      409
    );
  return {
    ...(c.ownerScreenshots ? { ownerScreenshots: c.ownerScreenshots } : {}),
    ...(c.projectGit ? { projectGit: c.projectGit } : {}),
    ...(c.peytonChecks ? { peytonChecks: c.peytonChecks } : {}),
    ...(c.externalDocumentation ? { externalDocumentation: c.externalDocumentation } : {}),
    project: c.project,
    ticket: c.ticket,
    currentPhase: c.currentPhase,
    request: c.request,
    acceptedPrerequisites: c.acceptedPrerequisites,
    previousRuns: c.previousRuns,
    sharedProjectKnowledge: c.sharedProjectKnowledge,
    contextPolicy: c.contextPolicy
  };
}
export function workflowState(ticket, project, evidence) {
  return hash({
    projectId: project.id,
    path: project.path,
    permissions: project.permissions,
    context: project.context,
    decisions: project.decisions,
    screenshots: ticket.screenshots,
    revision: ticket.revision,
    requirements: ticket.requirements,
    acceptance: ticket.acceptance,
    ...(ticket.riskFirst ? { riskFirst: ticket.riskFirst } : {}),
    phases: ticket.phases.map(p => ({ id: p.id, name: p.name, assignment: p.assignment, status: p.status })),
    answers: ticket.questions.filter(q => q.answer).map(q => [q.id, q.answer]),
    notes: [
      ...new Set(
        (ticket.notes ?? [])
          .filter(n => !(ticket.notes ?? []).some(other => other.supersedes === n.id))
          .map(n => n.text.trim())
      )
    ],
    evidence
  });
}
const questionKey = r => hash((r.result?.questions ?? []).map(q => q.toLowerCase().replace(/\s+/g, ' ').trim()).sort());
export function repeatedBlocker(run, runs) {
  if (run.type !== 'execute') return null;
  if (run.status === 'failed') {
    const previous = runs
      .filter(
        r =>
          r.id !== run.id &&
          r.type === run.type &&
          r.ticketId === run.ticketId &&
          r.phaseId === run.phaseId &&
          r.revision === run.revision
      )
      .at(-1);
    return previous?.status === 'failed' &&
      previous.error === run.error &&
      previous.efficiency?.stateFingerprint &&
      previous.efficiency.stateFingerprint === run.efficiency?.stateFingerprint
      ? {
          reason:
            'The same failure repeated with unchanged inputs. Check tool availability, connection or test setup, then add new evidence or a decision explaining a different approach before retrying.',
          runIds: [previous.id, run.id]
        }
      : null;
  }
  if (run.result?.outcome !== 'needs_input' || !run.result.questions?.length) return null;
  const previous = runs
    .filter(
      r =>
        r.id !== run.id &&
        r.ticketId === run.ticketId &&
        r.phaseId === run.phaseId &&
        r.revision === run.revision &&
        r.type === 'execute'
    )
    .at(-1);
  if (previous?.result?.outcome !== 'needs_input' || questionKey(previous) !== questionKey(run)) return null;
  // A changed known build/source is new evidence; let its observation proceed.
  if (
    previous.efficiency?.evidence &&
    run.efficiency?.evidence &&
    previous.efficiency.evidence !== run.efficiency.evidence
  )
    return null;
  return {
    reason:
      'The worker repeated the same question without demonstrated new build evidence. Add new evidence or a decision describing a different approach before continuing.',
    runIds: [previous.id, run.id]
  };
}

import { createHash } from 'node:crypto';
import { fail, now } from './store.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clip = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
const signature = value =>
  clip(value)
    .toLowerCase()
    .replace(/\b[\da-f]{8,}\b|\b\d+\b/g, '#');

// Derived locally from recorded incidents, never from instructions a worker can approve.
export function learningProposals({ tickets, runs, decisions = [], workspace, clock = Date.now() }) {
  const selected = new Map(
    tickets.filter(t => !t.deletedAt && (!workspace || t.workspace === workspace)).map(t => [t.id, t])
  );
  const groups = new Map();
  const incidents = new Map(),
    ticketIds = new Map();
  const recent = value => {
    const at = Date.parse(value);
    return Number.isFinite(at) && at >= clock - 90 * 86400000 && at <= clock + 60000;
  };
  function add(ticket, kind, message, source) {
    const key = digest([ticket.projectId, kind, signature(message)]).slice(0, 24);
    const group = groups.get(key) ?? {
      id: key,
      projectId: ticket.projectId,
      workspace: ticket.workspace,
      kind,
      message: clip(message),
      sources: []
    };
    const seen = incidents.get(key) ?? new Set(),
      ids = ticketIds.get(key) ?? new Set();
    const incident = `${ticket.id}:${source.revision}`;
    if (!seen.has(incident)) {
      seen.add(incident);
      ids.add(ticket.id);
      if (group.sources.length < 20) group.sources.push({ ticketId: ticket.id, title: ticket.title, ...source });
    }
    incidents.set(key, seen);
    ticketIds.set(key, ids);
    group.incidentCount = seen.size;
    groups.set(key, group);
  }
  for (const run of runs) {
    const ticket = selected.get(run.ticketId);
    if (!ticket || run.deletedAt || !recent(run.endedAt ?? run.startedAt)) continue;
    const source = { runId: run.id, revision: run.revision, at: run.endedAt ?? run.startedAt };
    if (run.claimCheck?.passed === false)
      add(ticket, 'evaluation', 'Worker claims contradicted recorded activity', {
        ...source,
        detail: clip((run.claimCheck.failures ?? []).join(' '))
      });
    for (const finding of run.testIntegrity?.findings ?? [])
      add(ticket, 'test', `Test integrity: ${finding.kind}`, {
        ...source,
        path: finding.path,
        detail: clip(finding.text)
      });
    if (run.type === 'verification' && run.status === 'failed')
      for (const check of run.report?.checks ?? [])
        if (!check.passed)
          add(ticket, 'test', `${check.name}: ${check.error || 'failed'}`, {
            ...source,
            detail: clip(check.error || check.name)
          });
  }
  for (const ticket of selected.values())
    for (const review of ticket.reviews ?? []) {
      if (review.decision !== 'request_changes' || !recent(review.at)) continue;
      add(ticket, 'test', review.feedback, {
        reviewId: review.id,
        revision: review.revision,
        at: review.at,
        detail: clip(review.feedback)
      });
    }
  return [...groups.values()]
    .filter(group => ticketIds.get(group.id).size >= 2)
    .map(group => {
      const saved = decisions.find(d => d.id === `learning:${group.id}`);
      const draft = saved?.ticketId ? selected.get(saved.ticketId) : null;
      const status = draft?.status === 'done' ? 'built' : (saved?.status ?? 'proposed');
      return {
        ...group,
        fingerprint: digest([group.sources, group.incidentCount]),
        status,
        ticketId: saved?.ticketId ?? null,
        title: `Prevent recurrence: ${group.message.slice(0, 150)}`,
        requirements: `Investigate these recorded incidents and add the smallest useful ${group.kind === 'evaluation' ? 'synthetic model evaluation' : 'regression check'}.\nFailure pattern: ${group.message}\nSources: ${group.sources.map(s => `ticket ${s.ticketId}, revision ${s.revision}, ${s.runId ? `run ${s.runId}` : `review ${s.reviewId}`}${s.path ? `, ${s.path}` : ''}`).join('; ')}.\nUse synthetic fixtures only. Preserve existing requirements, permissions and checks. Do not copy private project records into public source or change routing or prompts automatically.`,
        acceptance:
          'AC1: A synthetic reproduction demonstrates the recorded failure before the fix or guard.\nAC2: The regression check passes with the fix or guard and detects a deliberately broken variant.\nAC3: Existing checks still pass and the report states exactly what the new check covers and its limitations.'
      };
    })
    .sort((a, b) => b.sources.length - a.sources.length || a.id.localeCompare(b.id));
}

export function createLearningProposals(store) {
  const list = (workspace, records = null) => {
    const tickets = records?.tickets ?? store.all('tickets', { includeDeleted: true }),
      decisions = records?.decisions ?? store.all('local_settings');
    const current = learningProposals({ tickets, runs: records?.runs ?? store.all('runs'), decisions, workspace });
    for (const saved of decisions) {
      if (
        !saved.proposal ||
        (workspace && saved.proposal.workspace !== workspace) ||
        current.some(p => p.id === saved.proposal.id)
      )
        continue;
      const ticket = tickets.find(t => t.id === saved.ticketId);
      current.push({
        ...saved.proposal,
        status: ticket?.status === 'done' ? 'built' : saved.status,
        ticketId: saved.ticketId
      });
    }
    return current;
  };
  function act(projectId, key, body) {
    return store.atomic(() => {
      const project = store.get('projects', projectId);
      const proposal = list(project.workspace).find(p => p.projectId === projectId && p.id === key);
      if (!proposal || proposal.fingerprint !== body.fingerprint)
        throw fail('Learning evidence changed. Refresh before reviewing the proposal.', 409);
      if (proposal.status !== 'proposed') throw fail('This proposal was already reviewed.', 409);
      if (!['draft', 'dismiss'].includes(body.action)) throw fail('Choose draft or dismiss.');
      let ticket = null;
      if (body.action === 'draft') {
        ticket = store.newTicket(project, {
          title: proposal.title,
          requirements: proposal.requirements,
          acceptance: proposal.acceptance,
          phases: ['Build', 'Verify'],
          provider: null
        });
        ticket.learningSource = { proposalId: proposal.id, kind: proposal.kind, sources: proposal.sources };
        store.put('tickets', ticket);
      }
      store.put('local_settings', {
        id: `learning:${key}`,
        projectId,
        status: ticket ? 'drafted' : 'dismissed',
        ticketId: ticket?.id ?? null,
        fingerprint: proposal.fingerprint,
        proposal,
        reviewedAt: now()
      });
      return { ticket, status: ticket ? 'drafted' : 'dismissed' };
    });
  }
  return { list, act };
}

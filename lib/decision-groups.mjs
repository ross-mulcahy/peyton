import { createHash } from 'node:crypto';
import { recordChange } from './decision-review.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { fail, now, text } from './store.mjs';
import { recoveryAllowed } from './mission-budget.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => hash(JSON.stringify(value));
const normalize = s => s.trim().replace(/\s+/g, ' ').replace(/\?$/, '').trim().toLowerCase();
// Only unqualified presentation choices may travel between tickets.
// Never infer authority from an answer, a recommendation or a similar title.
const subjects =
  'date format|time format|colour scheme|color scheme|spelling|language|font family|font size|theme|label casing|measurement units|number format';
const preference = new RegExp(
  '^(?:which|what) (?:default |project )?(' +
    subjects +
    ')(?: should (?:we|the project|the app|i) use| do you prefer| would you prefer| should be used)(?: (?:by default|for (?:this|the) project))?$',
  'i'
);
export function preferenceKey(question) {
  return preference.exec(normalize(question))?.[1].replace('colour', 'color') ?? '';
}
const routineAnswer = value =>
  /^[\p{L}\p{N} .,:_/+-]{1,80}$/u.test(value) &&
  !/(?:approv|allow|authoriz|permission|secret|password|token|keychain|network|send|access|delete|pay|publish|credential|https?:|ignore|execute|command|\b(?:yes|no)\b)/i.test(
    value
  );
const activeDecisions = p => (p.decisions ?? []).filter(d => !p.decisions.some(other => other.supersedes === d.id));
const ref = (ticket, q) => ({
  ticketId: ticket.id,
  ref: 'question:' + q.id,
  sourceId: 'k-' + hash(ticket.id + ':question:' + q.id + ':' + q.answer).slice(0, 12)
});
export const decisionEligible = ticket =>
  !['done', 'draft'].includes(ticket.status) &&
  !ticket.deletedAt &&
  !ticket.executionBlocker &&
  !ticket.liveConfirmation &&
  !ticket.appConnector &&
  !ticket.loopGuard &&
  !reviewUnresolved({
    ...ticket,
    decisionReviews: (ticket.decisionReviews ?? []).filter(r => !(r.status === 'pending' && r.waitForAnswers))
  }) &&
  !['interrupted', 'workflow_loop'].includes(ticket.condition);
const ownerChoice = question =>
  /\b(?:approv\w*|accept\w*|confirm\w*|permission\w*|authori[sz]\w*|budget|spend\w*|pay\w*|billing|subscription|cost\w*|scope|publish\w*|delet\w*|send\w*|credentials?|account|password|sign in|access|remove|merge|purchase|live|grant|connect|deploy|screenshot|looks right)\b/i.test(
    question
  );
const stopWords = new Set(
  'this should what which when where could there please would have with from that will need your ticket project about after before'.split(
    ' '
  )
);
const terms = s => new Set((s.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter(w => !stopWords.has(w)));
const settingId = (project, key) => 'question-default:' + project.id + ':' + key;

// Rebuild groups from current records on every submission, including the
// source answer and every affected ticket version in the optimistic lock.
export function decisionGroups(project, tickets, settings = []) {
  const peers = tickets.filter(t => !t.deletedAt && t.projectId === project.id && t.workspace === project.workspace);
  const groups = new Map();
  for (const t of peers.filter(decisionEligible)) {
    for (const q of t.questions ?? []) {
      if (q.answer) continue;
      const key = preferenceKey(q.question);
      const shared =
        !key &&
        !ownerChoice(q.question) &&
        /\b(?:project[- ]wide|for (?:the|this) project|across (?:the|all) (?:project|tickets))\b/i.test(q.question) &&
        !/[[\]<>]/.test(q.question);
      const id = key || (shared ? 'shared:' + normalize(q.question) : '') || t.id + ':' + q.id;
      if (!groups.has(id))
        groups.set(id, { key, groupable: Boolean(key || shared), question: q.question, targets: [] });
      groups.get(id).targets.push({
        ticketId: t.id,
        questionId: q.id,
        revision: t.revision,
        updatedAt: t.updatedAt,
        title: t.title,
        question: q.question,
        phase: t.phases?.find(p => p.status !== 'completed')?.name
      });
    }
  }
  return [...groups.values()].map(group => {
    const { key, question } = group;
    const sensitive = ownerChoice(question);
    const candidates = [];
    const requested = terms(question);
    const related = activeDecisions(project)
      .filter(d => {
        const words = terms(d.text);
        return [...requested].filter(w => words.has(w)).length >= 2;
      })
      .slice(-3)
      .map(d => ({ id: d.id, text: d.text.slice(0, 450) }));
    if (key) {
      for (const d of activeDecisions(project)) {
        const pair = /^(?:default |project )?([^:=\n]+)[:=]\s*(.+)$/i.exec(d.text.trim());
        if (pair && normalize(pair[1]).replace('colour', 'color') === key && routineAnswer(pair[2]))
          candidates.push({ answer: pair[2], label: 'Project decision', decisionId: d.id });
      }
    }
    for (const t of peers) {
      if (reviewUnresolved(t)) continue;
      for (const prior of t.questions ?? []) {
        if (!prior.answer || prior.answerOrigin || !routineAnswer(prior.answer) || sensitive) continue;
        if (key ? preferenceKey(prior.question) !== key : normalize(prior.question) !== normalize(question)) continue;
        if (!group.groupable && t.id !== group.targets[0].ticketId) continue;
        candidates.push({ answer: prior.answer, label: t.title, ...ref(t, prior) });
      }
    }
    const unique = new Set(candidates.map(c => normalize(c.answer)));
    const conflict = unique.size > 1;
    const saved = key && settings.find(s => s.id === settingId(project, key) && !s.disabled);
    const source = saved && candidates.find(c => c.sourceId === saved.sourceId && c.ticketId === saved.ticketId);
    const reusable = Boolean(
      source &&
      !conflict &&
      saved.answer === source.answer &&
      saved.projectId === project.id &&
      saved.key === key &&
      saved.ref === source.ref
    );
    const recommendation = (!conflict && (source || candidates[0])) || null;
    const decision = {
      ...group,
      sensitive,
      related,
      conflict,
      reusable,
      recommendation,
      sources: candidates.slice(-5)
    };
    return { ...decision, version: digest([project.id, project.updatedAt, decision, saved || null]) };
  });
}
function answer(ticket, question, value, source = null) {
  recordChange(ticket, {
    kind: 'answer',
    questionId: question.id,
    text: value,
    previousText: '',
    ...(source ? { actor: 'project_context', sources: [source] } : {})
  });
  question.answer = value;
  question.answeredAt = now();
  if (source) {
    question.answerOrigin = 'project_context';
    question.answerSources = [source];
  }
  ticket.condition = ticket.questions.some(q => !q.answer) ? 'needs_input' : '';
}

export function answerGroup(app, projectId, body) {
  const { store } = app;
  return store.atomic(() => {
    const project = store.get('projects', projectId);
    const group = decisionGroups(project, store.all('tickets'), store.all('local_settings')).find(
      g => g.version === body.version
    );
    if (!group?.groupable || group.targets.length > 100)
      throw fail('The decision or its sources changed. Review the current questions.', 409);
    const value = text(body.answer, 'Answer', 10000, true);
    if (
      body.remember === true &&
      (!group.key ||
        !routineAnswer(value) ||
        group.conflict ||
        (group.recommendation && normalize(group.recommendation.answer) !== normalize(value)))
    )
      throw fail('Only a short, unambiguous display preference can be reused.');
    let source;
    for (const target of group.targets) {
      const t = store.get('tickets', target.ticketId);
      if (app.findRun(t.id) || app.queue.current(t.id)?.status === 'running')
        throw fail('A selected ticket is active.', 409);
      const q = t.questions.find(q => q.id === target.questionId);
      answer(t, q, value);
      source ??= ref(t, q);
      store.put('tickets', t);
    }
    if (body.remember === true)
      store.put('local_settings', {
        id: settingId(project, group.key),
        ...source,
        answer: value,
        key: group.key,
        projectId,
        createdAt: now()
      });
    return { count: group.targets.length };
  });
}

// Reuse only owner-designated project defaults, once per question type per
// revision. The usual decision review still decides how to continue.
export function reusePreferences(app, ticket, run) {
  const { store } = app,
    project = store.get('projects', ticket.projectId);
  if (project.autonomy !== 'L4' || !decisionEligible(ticket) || ticket.condition !== 'needs_input' || !run.queueId)
    return;
  const mission = app.autopilot.status(project.id),
    job = app.queue.current(ticket.id);
  if (
    mission?.status !== 'running' ||
    mission.level !== 'L4' ||
    mission.trial ||
    !mission.ticketIds.includes(ticket.id) ||
    job?.id !== run.queueId ||
    job.status !== 'running' ||
    job.mode !== 'continue' ||
    job.activeRunId !== run.id ||
    job.manualPause ||
    job.pauseRequested ||
    app.queue.preferences().paused ||
    !recoveryAllowed(mission, project, ticket.id, store.all('runs'))
  )
    return;
  const peers = store.where('tickets', 'projectId', project.id).map(t => (t.id === ticket.id ? ticket : t));
  applySavedPreferences(ticket, decisionGroups(project, peers, store.all('local_settings')), run.id);
}

// Use the same authority for a newly asked question and an existing hold.
// A suggestion, textual project note or another automatic answer never qualifies.
export function applySavedPreferences(ticket, groups, runId = undefined) {
  const applied = [];
  if (!decisionEligible(ticket) || ticket.condition !== 'needs_input') return applied;
  for (const g of groups) {
    if (
      !g.reusable ||
      !g.key ||
      g.conflict ||
      g.sensitive ||
      !g.recommendation?.sourceId ||
      ticket.questions.some(q => q.answer && preferenceKey(q.question) === g.key)
    )
      continue;
    for (const target of g.targets.filter(t => t.ticketId === ticket.id && t.revision === ticket.revision)) {
      const q = ticket.questions.find(q => q.id === target.questionId);
      if (!q || q.answer || q.question !== target.question || (runId !== undefined && q.runId !== runId)) continue;
      const { ticketId, ref, sourceId, answer: value } = g.recommendation;
      answer(ticket, q, value, { ticketId, ref, sourceId });
      applied.push({ questionId: q.id, key: g.key, sourceId, ticketId });
    }
  }
  return applied;
}

export function currentPreferences(project, tickets, settings) {
  return settings
    .filter(s => s.id.startsWith('question-default:' + project.id + ':') && !s.disabled)
    .map(s => {
      const t = tickets.find(
        t => t.id === s.ticketId && t.projectId === project.id && t.workspace === project.workspace && !t.deletedAt
      );
      const q = t?.questions?.find(q => q.answer && !q.answerOrigin && ref(t, q).sourceId === s.sourceId);
      return {
        key: s.key,
        projectId: project.id,
        sourceId: s.sourceId,
        ticketId: s.ticketId,
        answer: q?.answer ?? '',
        current: Boolean(q)
      };
    });
}
export function forgetPreference(app, projectId, body) {
  const key = text(body.key, 'Preference', 80, true);
  const id = settingId(app.store.get('projects', projectId), key);
  const saved = app.store.get('local_settings', id);
  if (saved.disabled || body.sourceId !== saved.sourceId || saved.projectId !== projectId)
    throw fail('The preference changed. Refresh first.', 409);
  app.store.put('local_settings', { id, disabled: true, projectId, key, updatedAt: now() });
  return { removed: true };
}

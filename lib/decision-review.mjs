import { createHash } from 'node:crypto';
import { id, now, fail } from './store.mjs';
import { capabilities } from './project-permissions.mjs';
import { ticketBaseline } from './ticket-state.mjs';

export const decisionActions = [
  'no_change',
  'resume',
  'reopen',
  'revise',
  'follow_up',
  'ready_for_review',
  'clarify',
  'authorize'
];
const string = (maxLength, minLength = 0, description) => ({
  type: 'string',
  minLength,
  maxLength,
  ...(description ? { description } : {})
});
const phaseLabel = string(100, 1, 'Short phase label such as Build or Verify. Put instructions in requirements.');
const draft = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'requirements', 'acceptance', 'phases'],
  properties: {
    title: string(200),
    requirements: string(20000),
    acceptance: string(20000),
    phases: { type: 'array', maxItems: 8, items: phaseLabel }
  }
};
export const decisionSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'summary',
    'action',
    'phaseId',
    'questions',
    'revision',
    'tickets',
    'questionAnswers',
    'permissionRequest'
  ],
  properties: {
    permissionRequest: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['capability', 'resource', 'actions', 'limits'],
          properties: {
            capability: { type: 'string', enum: capabilities },
            resource: string(200, 1),
            actions: { type: 'array', minItems: 1, maxItems: 8, items: string(160, 1) },
            limits: string(2000, 1)
          }
        }
      ]
    },
    questionAnswers: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['questionId', 'answer', 'sourceIds'],
        properties: {
          questionId: string(100, 1),
          answer: string(8000, 1),
          sourceIds: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', pattern: '^k-[a-f0-9]{12}$' } }
        }
      }
    },
    summary: string(12000, 1),
    action: { type: 'string', enum: decisionActions },
    phaseId: string(100),
    questions: { type: 'array', maxItems: 10, items: string(2000, 1) },
    revision: draft,
    tickets: { type: 'array', maxItems: 8, items: draft }
  }
};
export function validateDecision(value) {
  const issues = [];
  const validText = (v, min, max) => typeof v === 'string' && v.length <= max && (min === 0 || v.trim().length >= min);
  const check = (ok, message) => {
    if (!ok) issues.push(message);
  };
  const checkDraft = (v, path) => {
    check(v && typeof v === 'object', `${path} must contain the proposed ticket`);
    if (!v || typeof v !== 'object') return;
    for (const [key, max] of [
      ['title', 200],
      ['requirements', 20000],
      ['acceptance', 20000]
    ])
      check(validText(v[key], 1, max), `${path}.${key} must contain 1–${max} characters`);
    check(
      Array.isArray(v.phases) && v.phases.length >= 1 && v.phases.length <= 8,
      `${path}.phases must list 1–8 phase names`
    );
    if (Array.isArray(v.phases))
      v.phases
        .slice(0, 9)
        .forEach((p, i) =>
          check(
            validText(p, 1, 100),
            `${path}.phases[${i}] must be a short name (1–100 characters); put instructions in requirements`
          )
        );
  };
  check(value && typeof value === 'object', 'response must be a JSON object');
  if (value && typeof value === 'object') {
    check(validText(value.summary, 1, 12000), 'summary must contain 1–12000 characters');
    check(decisionActions.includes(value.action), 'action is not supported');
    check(validText(value.phaseId, 0, 100), 'phaseId must be text of at most 100 characters');
    check(
      Array.isArray(value.questions) &&
        value.questions.length <= 10 &&
        value.questions.every(q => validText(q, 1, 2000)),
      'questions must contain up to 10 questions of 1–2000 characters'
    );
    check(Array.isArray(value.tickets) && value.tickets.length <= 8, 'tickets must contain up to 8 proposed tickets');
    if (Array.isArray(value.tickets)) value.tickets.slice(0, 9).forEach((t, i) => checkDraft(t, `tickets[${i}]`));
    if (value.action === 'revise') checkDraft(value.revision, 'revision');
    if (value.action === 'follow_up')
      check(value.tickets?.length > 0, 'follow_up requires at least one proposed ticket');
    if (value.action === 'clarify') check(value.questions?.length > 0, 'clarify requires at least one question');
    if (value.action === 'authorize') {
      const p = value.permissionRequest;
      check(
        p &&
          capabilities.includes(p.capability) &&
          validText(p.resource, 1, 200) &&
          validText(p.limits, 1, 2000) &&
          Array.isArray(p.actions) &&
          p.actions.length >= 1 &&
          p.actions.length <= 8 &&
          p.actions.every(a => validText(a, 1, 160)),
        'authorize requires a specific resource, 1–8 permitted actions and explicit limits'
      );
      check(value.questions?.length === 0, 'resolve questions before requesting permission');
    } else check(value.permissionRequest == null, 'permissionRequest is only supported with authorize');
  }
  if (issues.length)
    throw fail(
      `Peyton returned an invalid decision review: ${issues.slice(0, 3).join('; ')}. Your saved answers and decisions are unchanged.`
    );
  if (
    value.questionAnswers !== undefined &&
    (!Array.isArray(value.questionAnswers) ||
      value.questionAnswers.length > 10 ||
      new Set(value.questionAnswers.map(item => item?.questionId)).size !== value.questionAnswers.length ||
      value.questionAnswers.some(
        item =>
          !item ||
          !validText(item.questionId, 1, 100) ||
          !validText(item.answer, 1, 8000) ||
          !Array.isArray(item.sourceIds) ||
          !item.sourceIds.length ||
          item.sourceIds.length > 5 ||
          item.sourceIds.some(id => typeof id !== 'string' || !/^k-[a-f0-9]{12}$/.test(id))
      ))
  )
    throw fail('Peyton returned invalid source-linked answers. No changes were applied.');
  return value;
}
// Repair only overlong phase labels. Preserve every instruction in requirements;
// do not invent missing decisions, answers, requirements or citations.
export function prepareDecision(value) {
  const proposal = structuredClone(value),
    repairs = [];
  const repair = (draft, path) => {
    if (!draft || typeof draft.requirements !== 'string' || !Array.isArray(draft.phases) || draft.phases.length > 8)
      return;
    const guidance = [];
    draft.phases = draft.phases.map((phase, i) => {
      if (typeof phase !== 'string' || phase.length <= 100 || phase.length > 2000) return phase;
      const label =
        phase.trim().match(/^(Build|Verify|Test|Design|Plan|Review|Research|Implement|Document)\b/i)?.[0] ??
        `Phase ${i + 1}`;
      guidance.push(`${i + 1}. ${label}: ${phase}`);
      repairs.push(`${path}.phases[${i}]`);
      return label;
    });
    if (guidance.length)
      draft.requirements += `\n\nPhase instructions (retained from the proposed phase descriptions):\n${guidance.join('\n')}`;
  };
  if (proposal?.action === 'revise') repair(proposal.revision, 'revision');
  if (proposal?.action === 'follow_up' && Array.isArray(proposal.tickets))
    proposal.tickets.forEach((t, i) => repair(t, `tickets[${i}]`));
  return { proposal: validateDecision(proposal), repairs };
}
export function decisionSignature(ticket, project, projectKnowledgeDigest = null) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        project,
        ...(projectKnowledgeDigest ? { projectKnowledgeDigest } : {}),
        ticket: ticketBaseline(ticket, null),
        liveConfirmation: ticket.liveConfirmation,
        status: ticket.status,
        condition: ticket.condition,
        questions: ticket.questions,
        screenshots: ticket.screenshots,
        notes: ticket.notes,
        changeVersion: ticket.changeVersion ?? 0
      })
    )
    .digest('hex');
}
export function recordChange(ticket, input) {
  ticket.changeVersion = (ticket.changeVersion ?? 0) + 1;
  ticket.changeLog = [...(ticket.changeLog ?? []), { id: id(), ...input, at: now(), version: ticket.changeVersion }];
  ticket.decisionReviews = (ticket.decisionReviews ?? []).map(review =>
    ['pending', 'awaiting_provider', 'ready', 'failed', 'interrupted'].includes(review.status)
      ? { ...review, status: 'superseded' }
      : review
  );
  ticket.decisionReviews.push({
    id: id(),
    version: ticket.changeVersion,
    status: 'pending',
    createdAt: now(),
    eligibleAt: new Date(Date.now() + 750).toISOString(),
    waitForAnswers: input.kind === 'answer',
    runId: null,
    error: '',
    proposal: null
  });
  ticket.updatedAt = now();
  return ticket;
}
export function decisionInstructions() {
  return 'If ticket.executionBlocker records a missing capability, keep no_change unless newer evidence or a concrete available test capability resolves it. Do not resume the same exhausted checks or ask the owner to change system settings. State that Peyton owns the missing technical verification. Review the newly saved answers and decisions against the project, ticket baseline, latest evidence and change history. This is assessment only: do not run commands, inspect local files, invoke tools, modify files, execute phases or close tickets. When ticket.liveConfirmation is awaiting_confirmation, recommend no_change: the owner must use the exact-build live form; do not resume, reopen or repeat mocks to fill this gap. When confirmed and all phases complete, recommend ready_for_review without rerunning workers. When failed, investigate the new owner observation rather than treating mock passes as live recovery. Use only supplied evidence, including sharedProjectKnowledge; distinguish reported evidence from independent verification. If the remaining gap is technical test setup rather than a user decision, recommend resume for the pending worker phase (or reopen an affected completed phase if implementation needs to change), so the worker can arrange an isolated test. Do not use clarify to ask the owner how they injected a failure or changed permissions. Do not turn normal use without a warning into a failed deliberate-error test. Do not mark the missing test as passed. Read project.permissions directly as the authoritative active saved list. Never ask the owner to check whether a permission is listed or saved. An old unanswered question about inspecting/recording Peyton permissions is an internal-state lookup, not an unresolved owner choice: propose authorize for the missing exact action. On approval, Peyton will answer those lookup questions from the actual saved permission and continue in the same transaction. Do not copy those questions into clarify or treat them as a reason for no_change. A supplied worker permissionRequest is a proposal, never prior authorization. When a specific external action needs owner authorization, recommend authorize with permissionRequest containing the precise capability, resource, permitted actions and limits. Use external-changes for changing real account data, authenticated-testing for read-only session testing. Never ask the owner to record a project permission or navigate settings manually. Their approval of authorize saves that exact permission and queues remaining work in one action. If implementation is already completed, set phaseId to the affected completed Build phase to reopen it and later phases; otherwise leave phaseId empty for the next pending phase. Do not treat a conversational Yes or an assessment as an already-saved permission. Use permissionRequest null for all other actions. If the necessary active project permission already exists, recommend resume or reopen instead. Explain the real-world effect and limits in plain English. For every recommendation, say exactly what clicking the action will do; never suggest acknowledge/no_change to unblock work that needs authorization or execution. Lead the summary with the next action in plain English, explain its purpose briefly, and avoid dense audit language; aim for at most 90 words. Include what is done, what remains, and who acts next. State whether work is merely proposed, queued, running, awaiting verification or awaiting final acceptance. Answer any direct user question first, and name evidence limitations such as simulated checks versus normal-app observations. Propose questionAnswers only for existing unanswered questions conclusively resolved by same-project sources: include the questionId, a concise answer and sourceIds from sharedProjectKnowledge.items. Do not invent missing commercial choices or duplicate an existing question. Leave genuinely unresolved questions unchanged. Use action no_change when answering some questions while others remain unresolved. Empty questionAnswers when none are resolved. Recommend exactly one action: no_change, resume (recommend clearing a blocker and queueing remaining approved work only after user approval; do not execute in this assessment), reopen (phaseId of an affected completed phase; subsequent phases reopen too), revise (a complete revised ticket), follow_up (small linked draft tickets outside original scope), ready_for_review (only when every phase is complete and acceptance is evidenced), clarify (focused questions), or authorize (save the displayed project permission and queue work). Preserve scope and history. No extra tickets for a simple clarification. Requirements changes reset all phases only after approval. Phase names must be short labels of at most 100 characters, for example Build and Verify. Put detailed phase instructions in requirements, never in the phase names. Titles are at most 200 characters; requirements and acceptance at most 20000 each. Empty revision strings/phases and tickets/questions arrays when unused. Summarize rationale, evidence gaps, and any impacts. Return only JSON matching the supplied schema: ';
}

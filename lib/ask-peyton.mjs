import { customerDelivery } from './customer-delivery.mjs';
// Ask Peyton: answers the owner's questions about a project from a compact summary of Peyton's own state.
// The summary is built here from the same next steps the UI shows, never by the model. Answers may point at
// tickets (buttons that open them) but never act: no approvals, permissions, spending or queue changes.
import { nextStep, todoList } from '../public/next-step.js';

export const chatVersion = 'ask-peyton-v1';
export const CHAT_HISTORY_LIMIT = 50;
export const QUESTION_LIMIT = 2000;
// About 8,000 input tokens of state; older or settled tickets shrink to one line first.
export const SUMMARY_LIMIT = 30000;
const HISTORY_TURNS = 6;

export const chatSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'links'],
  properties: {
    answer: { type: 'string' },
    links: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'kind'],
        properties: {
          code: { type: 'string' },
          kind: { type: 'string', enum: ['open', 'review'] }
        }
      }
    }
  }
};

export const ticketCode = ticket => `PT-${ticket.id.slice(0, 5).toUpperCase()}`;
const clip = (text, max) => {
  const value = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
};

/**
 * The state the model answers from: the project's to-do list and each open ticket's next step.
 * @param {{ project: any, data: any, ticketId?: string }} input
 */
export function chatSummary({ project, data, ticketId }) {
  const tickets = (data.tickets ?? []).filter(t => t.projectId === project.id && !t.deletedAt);
  const byId = new Map(tickets.map(t => [t.id, t]));
  const focus = ticketId ? byId.get(ticketId) : null;
  const related = focus
    ? new Set([
        focus.id,
        ...(focus.dependencies ?? []),
        ...tickets.filter(t => t.dependencies?.includes(focus.id)).map(t => t.id)
      ])
    : null;
  const todo = todoList(data, { projectId: project.id });
  const line = ticket => {
    const step = nextStep(ticket, data);
    return { ticket, step };
  };
  const open = tickets.filter(t => t.status !== 'done').map(line);
  const done = tickets.filter(t => t.status === 'done');
  // Detail goes first to the scoped ticket and its neighbours, then to what needs the owner, then the rest.
  const rank = ({ ticket, step }) =>
    related?.has(ticket.id) ? 0 : step.needsYou ? 1 : step.owner === 'peyton' ? 2 : 3;
  open.sort((a, b) => rank(a) - rank(b));
  const detailed = ({ ticket, step }) => {
    const unanswered = (ticket.questions ?? []).filter(q => !q.answer).map(q => clip(q.question, 300));
    const lastRun = (data.runs ?? [])
      .filter(r => r.ticketId === ticket.id && ['execute', 'verification', 'review'].includes(r.type))
      .at(-1);
    return {
      code: ticketCode(ticket),
      title: clip(ticket.title, 160),
      status: step.status,
      whoActs: step.owner,
      headline: clip(step.headline, 200),
      nextStep: clip(step.next, 600),
      ...(step.unblocks.length ? { unblocks: step.unblocks.map(id => ticketCode(byId.get(id) ?? { id })) } : {}),
      ...(ticket.dependencies?.length
        ? {
            waitsFor: ticket.dependencies
              .map(id => byId.get(id))
              .filter(Boolean)
              .map(t => `${ticketCode(t)} ${t.status === 'done' ? '(accepted)' : '(not accepted)'}`)
          }
        : {}),
      ...(unanswered.length ? { openQuestions: unanswered } : {}),
      phases: (ticket.phases ?? []).map(p => `${p.name}: ${p.status}`).join(', '),
      ...(lastRun
        ? {
            lastRun: clip(
              `${lastRun.type} ${lastRun.status}${lastRun.result?.outcome ? ` (${lastRun.result.outcome})` : ''}: ${lastRun.error || lastRun.result?.summary || ''}`,
              400
            )
          }
        : {}),
      requirements: clip(ticket.requirements, related?.has(ticket.id) ? 1500 : 500),
      acceptance: clip(ticket.acceptance, related?.has(ticket.id) ? 1500 : 500)
    };
  };
  const brief = ({ ticket, step }) => ({
    code: ticketCode(ticket),
    title: clip(ticket.title, 120),
    status: step.status,
    nextStep: clip(step.next, 160)
  });
  const build = full => ({
    project: {
      name: project.name,
      brief: clip(project.brief, 1500),
      autonomy: project.autonomy ?? 'L0',
      openTickets: open.length,
      acceptedTickets: done.length
    },
    ...(focus ? { askingAbout: ticketCode(focus) } : {}),
    yourToDo: todo.map(({ ticket, step }) => ({
      code: ticketCode(ticket),
      title: clip(ticket.title, 120),
      do: clip(step.next, 300),
      unblocks: step.unblocks.length
    })),
    openTickets: open.map((item, index) => (index < full ? detailed(item) : brief(item))),
    accepted: done.slice(-20).map(t => `${ticketCode(t)} ${clip(t.title, 80)}`)
  });
  let full = open.length,
    summary = build(full);
  while (JSON.stringify(summary).length > SUMMARY_LIMIT && full > 0) {
    full = Math.max(0, full - Math.max(1, Math.ceil(full / 4)));
    summary = build(full);
  }
  return summary;
}

export function chatPrompt({ summary, history = [], question }) {
  const turns = history.slice(-HISTORY_TURNS).map(turn => ({ role: turn.role, text: clip(turn.text, 1200) }));
  return [
    customerDelivery,
    'You are Ask Peyton, the help desk inside Peyton, a local project board where Peyton coordinates delivery and the customer evaluates the product.',
    'Answer the owner from PEYTON STATE below, which Peyton built from its own records. It is the only source of truth: do not guess at anything it does not say. If it does not say, answer that Peyton’s records don’t say and name the ticket to open.',
    'Be brief and plain: lead with the answer, then at most a few short sentences. When asked what the owner should do, use yourToDo in order, naming ticket titles. Separate genuine customer decisions from work for Peyton. For the supporting record, point to Project history.',
    'You cannot do anything yourself. Never claim to have approved, started, changed or queued anything, and never tell the owner to grant permissions, approve spending or change sandbox settings unless yourToDo already says so.',
    'You may add links to tickets that appear in PEYTON STATE: kind "review" only for a ticket whose status is "Ready for your review", otherwise kind "open". At most three links.',
    'Return JSON: {"answer": string, "links": [{"code": "PT-XXXXX", "kind": "open" | "review"}]}.',
    '',
    'PEYTON STATE:',
    JSON.stringify(summary),
    '',
    ...(turns.length ? ['EARLIER IN THIS CONVERSATION:', JSON.stringify(turns), ''] : []),
    'OWNER’S QUESTION:',
    clip(question, QUESTION_LIMIT)
  ].join('\n');
}

/** Keeps only links to tickets in the summary, in the allowed kind; anything else is dropped. */
export function validateChatAnswer(value, summary) {
  if (!value || typeof value !== 'object' || typeof value.answer !== 'string' || !value.answer.trim())
    throw new Error('Ask Peyton returned no answer. Try asking again.');
  const known = new Map(
    [...(summary.openTickets ?? [])].map(t => [t.code, t.status === 'Ready for your review' ? 'review' : 'open'])
  );
  const links = [];
  for (const link of Array.isArray(value.links) ? value.links : []) {
    if (!link || typeof link.code !== 'string' || !known.has(link.code)) continue;
    const kind = link.kind === 'review' && known.get(link.code) === 'review' ? 'review' : 'open';
    if (!links.some(l => l.code === link.code)) links.push({ code: link.code, kind });
    if (links.length === 3) break;
  }
  return { answer: value.answer.trim().slice(0, 4000), links };
}

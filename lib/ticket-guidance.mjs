import { customerDelivery } from './customer-delivery.mjs';
import {
  indirectEvidence,
  indirectEvidenceText,
  observedText,
  unobservedValues,
  unobservedValuesText
} from '../public/acceptance-evidence.js';
// Ticket guidance: when a ticket keeps failing (the owner rejects it again and again, Peyton's fix loops run out,
// or every check passes but the owner still rejects it), Peyton diagnoses why from the ticket's own history and
// proposes concrete actions: split it, sharpen vague acceptance criteria, or ask the owner for samples. Each action
// is applied only by the owner's click, at every autonomy level.
import { createHash } from 'node:crypto';
import { blockingFindings } from './code-review.mjs';
import { buildAttempts } from './learning-ledger.mjs';
import { maxCheckFixAttempts } from './queue.mjs';
import { fail } from './store.mjs';

export const guidanceVersion = 'ticket-guidance-v1';
export const guidanceKinds = ['split', 'sharpen', 'ask_samples'];
// Two or more change requests on the same revision means the brief, not the build, is the likely problem.
export const REJECTION_LIMIT = 2;

const clip = (value, n) => {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > n ? text.slice(0, n - 1) + '…' : text;
};

/** The owner's change requests on this revision since they last accepted it. */
export function currentRejections(ticket) {
  const reviews = (ticket.reviews ?? []).filter(r => (r.revision ?? ticket.revision) === ticket.revision);
  const lastAccept = reviews.findLastIndex(r => r.decision === 'accept');
  return reviews.slice(lastAccept + 1).filter(r => r.decision === 'request_changes');
}

/**
 * Deterministic trouble signals for the ticket's current revision. No AI call.
 * @param {any} ticket
 * @param {any[]} runs this ticket's runs, in start order
 */
export function troubleSignals(ticket, runs) {
  if (!ticket || ticket.status === 'done') return [];
  const signals = [];
  const rejections = currentRejections(ticket);
  if (rejections.length >= REJECTION_LIMIT)
    signals.push({
      kind: 'repeated_rejections',
      count: rejections.length,
      text: `You requested changes ${rejections.length} times on this version of the ticket.`
    });
  const passed = new Map(buildAttempts(runs).map(a => [a.run.id, a.passed]));
  const verified = rejections.filter(review => {
    const ids = new Set(review.runIds ?? []);
    const lastBuild = runs.findLast(r => ids.has(r.id) && r.type === 'execute' && r.allowEdits);
    return lastBuild && passed.get(lastBuild.id) === true;
  });
  if (verified.length)
    signals.push({
      kind: 'checks_passed_owner_rejected',
      count: verified.length,
      text: `Peyton's checks passed ${verified.length === 1 ? 'once' : `${verified.length} times`} but you still rejected the work, so the checks do not capture what you want.`
    });
  // A named cause, not a trigger: acceptance that a configuration check or stand-in can satisfy
  // while the behaviour the owner sees is still wrong.
  const gaps = indirectEvidence(ticket);
  if (gaps.length) signals.push({ kind: 'indirect_os_evidence', count: gaps.length, text: indirectEvidenceText(gaps) });
  // Also a named cause, not a trigger: a failure pinned to an exact code or value nobody has observed.
  const pins = unobservedValues(ticket, observedText(ticket, runs));
  if (pins.length)
    signals.push({ kind: 'unobserved_exact_value', count: pins.length, text: unobservedValuesText(pins) });
  for (const phase of ticket.phases ?? []) {
    if ((phase.checkFailures ?? 0) > maxCheckFixAttempts)
      signals.push({
        kind: 'fix_loop_exhausted',
        count: phase.checkFailures,
        phase: phase.name,
        text: `Peyton's checks failed ${phase.checkFailures} times in ${phase.name} and the automatic fix attempts ran out.`
      });
    if ((phase.reviewFailures ?? 0) > maxCheckFixAttempts)
      signals.push({
        kind: 'review_rounds_exhausted',
        count: phase.reviewFailures,
        phase: phase.name,
        text: `The independent review sent ${phase.name} back ${phase.reviewFailures} times and the review rounds ran out.`
      });
  }
  return signals;
}

/** Changes whenever the trouble gets worse or the ticket is revised, so Peyton offers guidance once per episode. */
export const troubleSignature = (ticket, signals) =>
  signals.length
    ? createHash('sha256')
        .update(JSON.stringify([ticket.id, ticket.revision, signals.map(s => [s.kind, s.phase ?? '', s.count])]))
        .digest('hex')
        .slice(0, 16)
    : '';

const draft = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'requirements', 'acceptance', 'phases', 'after'],
  properties: {
    title: { type: 'string' },
    requirements: { type: 'string' },
    acceptance: { type: 'string' },
    phases: { type: 'array', items: { type: 'string' } },
    after: { type: 'array', items: { type: 'integer' } }
  }
};
export const guidanceSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['diagnosis', 'causes', 'actions'],
  properties: {
    diagnosis: { type: 'string' },
    causes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['cause', 'evidence'],
        properties: { cause: { type: 'string' }, evidence: { type: 'string' } }
      }
    },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'title', 'why', 'tickets', 'requirements', 'acceptance', 'questions'],
        properties: {
          kind: { type: 'string', enum: guidanceKinds },
          title: { type: 'string' },
          why: { type: 'string' },
          tickets: { type: 'array', items: draft },
          requirements: { type: 'string' },
          acceptance: { type: 'string' },
          questions: { type: 'array', items: { type: 'string' } }
        }
      }
    }
  }
};

const bad = message => fail(`Peyton returned invalid ticket guidance: ${message}. Nothing was changed.`, 502);
const textOk = (v, min, max) => typeof v === 'string' && v.length <= max && v.trim().length >= min;

/** Checks the model's guidance and keeps only the fields each action kind uses. */
export function validateGuidance(value) {
  if (!value || typeof value !== 'object') throw bad('not a JSON object');
  if (!textOk(value.diagnosis, 1, 3000)) throw bad('diagnosis must be 1–3000 characters');
  if (
    !Array.isArray(value.causes) ||
    value.causes.length > 5 ||
    !value.causes.every(c => c && textOk(c.cause, 1, 600) && textOk(c.evidence ?? '', 0, 1200))
  )
    throw bad('causes must list up to 5 causes with evidence');
  if (!Array.isArray(value.actions) || !value.actions.length || value.actions.length > 3)
    throw bad('actions must list 1–3 actions');
  const actions = value.actions.map((a, index) => {
    const where = `actions[${index}]`;
    if (!a || !guidanceKinds.includes(a.kind)) throw bad(`${where}.kind is not supported`);
    if (!textOk(a.title, 1, 200) || !textOk(a.why, 1, 1500)) throw bad(`${where} needs a title and a reason`);
    const base = { kind: a.kind, title: a.title.trim(), why: a.why.trim() };
    if (a.kind === 'split') {
      const tickets = a.tickets;
      if (!Array.isArray(tickets) || tickets.length < 2 || tickets.length > 5)
        throw bad(`${where} must split into 2–5 tickets`);
      return {
        ...base,
        tickets: tickets.map((t, i) => {
          if (
            !t ||
            !textOk(t.title, 1, 200) ||
            !textOk(t.requirements, 1, 20000) ||
            !textOk(t.acceptance, 1, 20000) ||
            !Array.isArray(t.phases) ||
            t.phases.length < 1 ||
            t.phases.length > 8 ||
            !t.phases.every(p => textOk(p, 1, 100))
          )
            throw bad(`${where}.tickets[${i}] needs a title, requirements, acceptance and 1–8 short phase names`);
          const after = [...new Set(Array.isArray(t.after) ? t.after : [])];
          if (!after.every(n => Number.isSafeInteger(n) && n >= 0 && n < i))
            throw bad(`${where}.tickets[${i}].after may only name earlier tickets`);
          return {
            title: t.title.trim(),
            requirements: t.requirements.trim(),
            acceptance: t.acceptance.trim(),
            phases: t.phases.map(p => p.trim()),
            after
          };
        })
      };
    }
    if (a.kind === 'sharpen') {
      if (!textOk(a.acceptance, 1, 20000) || !textOk(a.requirements ?? '', 0, 20000))
        throw bad(`${where} needs the sharpened acceptance criteria`);
      return { ...base, acceptance: a.acceptance.trim(), requirements: (a.requirements ?? '').trim() };
    }
    if (
      !Array.isArray(a.questions) ||
      !a.questions.length ||
      a.questions.length > 5 ||
      !a.questions.every(q => textOk(q, 1, 2000))
    )
      throw bad(`${where} must ask the owner 1–5 questions`);
    return { ...base, questions: a.questions.map(q => q.trim()) };
  });
  return {
    diagnosis: value.diagnosis.trim(),
    causes: value.causes.map(c => ({ cause: c.cause.trim(), evidence: String(c.evidence ?? '').trim() })),
    actions
  };
}

// The ticket's history, newest last, trimmed so one guidance call stays small (about 12 KB).
function history(ticket, runs) {
  const lines = [];
  const reviews = (ticket.reviews ?? []).filter(r => r.decision === 'request_changes').slice(-4);
  if (reviews.length) {
    lines.push('YOUR OWNER CHANGE REQUESTS (oldest first):');
    for (const r of reviews)
      lines.push(`- revision ${r.revision ?? '?'}, ${String(r.at ?? '').slice(0, 10)}: ${clip(r.feedback, 900)}`);
  }
  const notes = (ticket.notes ?? []).filter(n => n.source !== 'review').slice(-5);
  if (notes.length) {
    lines.push('', 'OWNER NOTES AND DECISIONS:');
    for (const n of notes) lines.push(`- ${clip(n.text, 500)}`);
  }
  const answered = (ticket.questions ?? []).filter(q => q.answer).slice(-5);
  if (answered.length) {
    lines.push('', 'ANSWERED QUESTIONS:');
    for (const q of answered) lines.push(`- Q: ${clip(q.question, 250)} A: ${clip(q.answer, 400)}`);
  }
  const attempts = buildAttempts(runs);
  if (attempts.length) {
    lines.push(
      '',
      `BUILD ATTEMPTS: ${attempts.length}, ${attempts.filter(a => a.passed).length} passed Peyton's gates first time.`
    );
    for (const { run, passed } of attempts.slice(-4))
      lines.push(
        `- ${run.phaseName}, revision ${run.revision}: ${passed ? 'passed gates' : 'sent back'}. Worker said: ${clip(run.result?.summary || run.error, 400)}`
      );
  }
  const reviewRounds = runs.filter(r => r.type === 'review' && r.review?.verdict === 'changes_requested').slice(-3);
  if (reviewRounds.length) {
    lines.push('', 'INDEPENDENT REVIEWER BLOCKING FINDINGS (latest rounds):');
    for (const run of reviewRounds) {
      for (const c of (run.review.criteria ?? []).filter(c => c.status === 'not_met').slice(0, 3))
        lines.push(`- ${c.id} not met: ${clip(c.evidence, 250)}`);
      for (const f of blockingFindings(run.review).slice(0, 3)) lines.push(`- ${clip(f.issue, 250)}`);
    }
  }
  const checks = runs.filter(r => r.type === 'verification' && r.postBuild && r.status === 'failed').slice(-2);
  if (checks.length) {
    lines.push('', 'FAILED CHECK RUNS (latest):');
    for (const run of checks) lines.push(`- ${clip(run.error || run.result?.summary, 400)}`);
  }
  const claims = runs.filter(r => r.type === 'execute' && r.claimCheck?.passed === false).slice(-2);
  if (claims.length) {
    lines.push('', 'CLAIMS THE WORKER MADE THAT PEYTON COULD NOT CONFIRM:');
    for (const run of claims) lines.push(`- ${clip((run.claimCheck.failures ?? []).join(' '), 300)}`);
  }
  return lines;
}

/**
 * One small prompt: fixed rules and schema first (a cacheable prefix), then this ticket.
 * @param {{ ticket: any, project: any, runs: any[], signals: any[], projectSignals?: any[] }} input
 */
export function guidancePrompt({ ticket, project, runs, signals, projectSignals = [] }) {
  const rerun = ticket.reviews?.findLast(r => r.decision === 'request_changes');
  const phaseIndex = rerun ? (ticket.phases ?? []).findIndex(p => p.id === rerun.phaseId) : -1;
  return [
    customerDelivery,
    "You advise the owner of a software ticket that keeps failing. Peyton's AI workers built it several times; checks, an independent reviewer or the owner kept sending it back. Find why from the history below and propose what the owner should change about the ticket itself. You do not write code and you change nothing: the owner reads your guidance and applies an action with one click.",
    '',
    'HOW TO DIAGNOSE',
    "1. Name the cause, not the symptom. Common causes: the ticket mixes objective goals (security, data handling) with subjective ones (looks good, reads well) that no check can verify; an acceptance criterion is vague (legible, clean, fast, nice) so workers and checks pass work the owner rejects; the ticket hides a second problem (for example blocked remote images make emails look broken) that keeps showing up as the owner's complaint; the scope is too large for one build; the owner's expectation lives only in their head and needs a sample.",
    '2. Quote the history as evidence: owner feedback, reviewer findings, check output. Do not invent facts that are not shown.',
    '3. If checks passed but the owner still rejected the work, the acceptance criteria do not capture what the owner wants. Say which criterion is missing or vague.',
    '4. If a criterion is about something the user sees in the operating system (a permission or Keychain prompt, a dialog, window focus, a notification, how real content renders) but can be met by checking configuration or a synthetic stand-in (a codesign requirement, an entitlement, a plist, a mock or fixture), that is the cause: the check passes while the real behaviour is still wrong. Propose sharpen with a criterion that observes the real behaviour directly (a screenshot or screen recording of the real app, or the owner confirming it) plus a negative control that shows the same observation fails without the change.',
    '5. If a criterion expects an exact error code, status, identifier or other value (an OSStatus such as errSec..., an errno, an HTTP status, an exit code) that no run output, owner note or answer in the history shows, it was probably guessed. A correct build then fails it when the real value differs. Propose sharpen with a property-style criterion that any correct value satisfies (for example "reads fail without prompting" instead of "fails with errSecInteractionNotAllowed"), keeping the exact value only where the history shows it was observed or the owner asked for it.',
    '',
    'HOW TO PROPOSE ACTIONS (1 to 3, best first)',
    '- split: replace this ticket with 2-5 smaller tickets that run in order. tickets[0] becomes this ticket (its history stays); the others are created new. Give each a title, requirements, concrete acceptance criteria and short phase names (Build, Verify). after lists the indexes of earlier tickets that must be accepted first. Put objective work first and subjective work last, with acceptance the owner can judge (named fixtures, a screenshot the owner approves, before and after examples).',
    '- sharpen: rewrite the acceptance criteria (and requirements, only when they must change; otherwise leave requirements empty) so each criterion is testable or names the sample the owner approves. Keep every existing objective criterion that is still right. Number them AC1, AC2...',
    '- ask_samples: 1-5 short questions asking the owner for the concrete examples Peyton lacks (a sample input, a reference screenshot, a "looks right" example). Ask only what the history shows is missing.',
    'Fill only the fields the action kind uses; leave the others as empty strings or arrays. Do not propose resuming or retrying as-is: the owner already has that button.',
    'Write for a busy owner: plain words, no jargon, diagnosis at most 120 words.',
    '',
    'Return JSON matching this schema: ' + JSON.stringify(guidanceSchema),
    '',
    `PROJECT: ${clip(project?.name, 120)}`,
    '',
    `TICKET: ${ticket.title}`,
    '',
    'REQUIREMENTS (verbatim):',
    clip(ticket.requirements, 4000),
    '',
    'ACCEPTANCE CRITERIA (verbatim):',
    clip(ticket.acceptance, 3000),
    '',
    `PHASES: ${(ticket.phases ?? []).map(p => `${p.name} (${p.status})`).join(', ')}`,
    phaseIndex >= 0
      ? `NEXT BUILD PLAN: after the latest change request Peyton reruns ${ticket.phases
          .slice(phaseIndex)
          .map(p => p.name)
          .join(' → ')} with the owner's feedback as a note.`
      : '',
    '',
    'TROUBLE SIGNALS:',
    ...signals.map(s => `- ${s.text}`),
    '',
    ...history(ticket, runs),
    ...(projectSignals.length
      ? [
          '',
          'RECENT OWNER FEEDBACK ON OTHER TICKETS IN THIS PROJECT (for patterns only):',
          ...projectSignals.slice(0, 5).map(s => `- ${clip(s.title, 80)}: ${clip(s.text, 250)}`)
        ]
      : [])
  ]
    .join('\n')
    .slice(0, 16000);
}

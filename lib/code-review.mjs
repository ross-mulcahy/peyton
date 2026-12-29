import { customerDelivery } from './customer-delivery.mjs';
// Independent review of a worker's change, in a fresh context that never sees the builder's own summary.
import { completeCriteria } from './review-proof.mjs';
import { readArtifact } from './artifacts.mjs';
import { fail } from './store.mjs';
import { capabilities, meteredProviders, supportsBoundedApi, workerProviders } from './providers.mjs';

export const codeReviewVersion = 'code-review-v7';
export const reviewDefaults = Object.freeze({
  id: 'review',
  enabled: true,
  allowPaidDecisions: false,
  provider: /** @type {'auto' | 'codex' | 'deepseek' | 'openrouter' | 'anthropic'} */ ('auto'),
  deepseekMaxUsdPerTicket: 0.25,
  chatMaxUsdPerProjectDay: 0.25
});
const DIFF_LIMIT = 80000;

export const reviewSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'criteria', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'changes_requested'] },
    summary: { type: 'string' },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'status', 'evidence'],
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['met', 'not_met', 'unclear'] },
          evidence: { type: 'string' }
        }
      }
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'breaks', 'file', 'line', 'issue', 'fix'],
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          breaks: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
          issue: { type: 'string' },
          fix: { type: 'string' }
        }
      }
    }
  }
};

// Preserve the existing automatic reviewer. Connecting a new API alone must
// never start sending an owner's project to a different paid service.
export const paidReviewer = preference => (meteredProviders.includes(preference) ? preference : 'deepseek');

export function reviewSettings(store, workspace = 'personal') {
  for (const id of ['review:' + workspace, 'review']) {
    try {
      const saved = store.get?.('local_settings', id);
      if (saved)
        return {
          ...reviewDefaults,
          ...saved,
          allowPaidDecisions: id !== 'review' && saved.allowPaidDecisions === true
        };
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  return { ...reviewDefaults };
}
export function saveReviewSettings(store, input) {
  const plain = input && typeof input === 'object' && !Array.isArray(input);
  if (!plain || typeof input.enabled !== 'boolean' || !['auto', ...workerProviders].includes(input.provider))
    throw fail('Choose whether independent review is on and which reviewer to prefer.');
  const workspace = input.workspace === undefined ? 'personal' : input.workspace;
  if (!['work', 'personal'].includes(workspace)) throw fail('Choose a Space for review settings.');
  const max = input.deepseekMaxUsdPerTicket;
  if (typeof max !== 'number' || !Number.isFinite(max) || max < 0 || max > 5)
    throw fail('The automatic paid review allowance must be between $0 and $5 per ticket.');
  if (
    (input.allowPaidDecisions !== undefined && typeof input.allowPaidDecisions !== 'boolean') ||
    (input.allowPaidDecisions &&
      (!input.workspace || !input.enabled || !supportsBoundedApi(input.provider) || max < 0.000001))
  )
    throw fail('Choose a Space, enable a direct paid reviewer and set a positive per-ticket allowance for decisions.');
  const chat = input.chatMaxUsdPerProjectDay ?? reviewSettings(store, workspace).chatMaxUsdPerProjectDay;
  if (typeof chat !== 'number' || !Number.isFinite(chat) || chat < 0 || chat > 5)
    throw fail('The Ask Peyton allowance must be between $0 and $5 per project per day.');
  store.put('local_settings', {
    id: 'review:' + workspace,
    workspace,
    allowPaidDecisions: input.allowPaidDecisions === true,
    enabled: input.enabled,
    provider: input.provider,
    deepseekMaxUsdPerTicket: Math.round(max * 1e6) / 1e6,
    chatMaxUsdPerProjectDay: Math.round(chat * 1e6) / 1e6
  });
  return reviewSettings(store, workspace);
}

// Only changed work is reviewed; a phase that edited nothing has nothing to review.
export function reviewApplies(store, { provider, allowEdits, phase, changedFiles, workspace = 'personal' }) {
  return (
    reviewSettings(store, workspace).enabled &&
    capabilities(provider).localFiles &&
    allowEdits &&
    changedFiles > 0 &&
    !/^(?:(?:automated |local )?(?:verify|verification|tests?|testing|qa))$/i.test(phase?.name?.trim() ?? '') &&
    phase?.assignment?.provider !== 'manual'
  );
}

// The change under review: every attempt in this phase and revision, newest kept first when over the limit.
export async function collectChange(dataDir, runs, verifiedTree = undefined) {
  const verified = !!verifiedTree && verifiedTree === runs.at(-1)?.adoptedChange?.after;
  const parts = [];
  let incomplete = false;
  for (const [index, run] of runs.entries()) {
    const start = parts.length;
    if (
      run.incompleteCapture ||
      run.artifactWarnings?.some(w =>
        /limit reached|baseline size|could not inspect|unavailable|could not be saved/i.test(w)
      )
    )
      incomplete = true;
    for (const artifact of run.artifacts ?? []) {
      if (
        artifact.kind !== 'diff' &&
        !(
          artifact.kind === 'file' &&
          artifact.media === 'text' &&
          !(run.artifacts ?? []).some(other => other.kind === 'diff' && other.path === artifact.path)
        )
      )
        continue;
      try {
        const { bytes } = await readArtifact(dataDir, run, artifact.id);
        parts.push({ attempt: index + 1, path: artifact.path, kind: artifact.kind, text: bytes.toString('utf8') });
      } catch {
        parts.push({ attempt: index + 1, path: artifact.path, kind: 'missing', text: '' });
      }
    }
    const captured = parts.slice(start);
    const paths = new Set(captured.map(item => item.path));
    const transient = new Set(verified ? run.adoptedChange?.transient : []);
    const expected = run.goalChange?.paths ?? [
      ...(run.adoptedChange?.paths ?? []),
      ...(run.activityLedger?.files ?? []).filter(path => !transient.has(path)),
      ...(run.result?.evidence?.filesChanged ?? [])
    ];
    if (
      captured.some(item => item.kind === 'missing') ||
      (run.artifacts ?? []).some(a => a.kind === 'file' && !paths.has(a.path)) ||
      expected.some(
        path =>
          !paths.has(String(path).replace(/^\.\//, '')) &&
          ![...paths].some(p => path === run.context?.project?.path + '/' + p)
      )
    )
      incomplete = true;
  }
  const kept = [];
  let size = 0;
  for (const part of [...parts].reverse()) {
    const block = `--- attempt ${part.attempt} · ${part.kind === 'file' ? 'new or snapshot file' : 'diff'} · ${part.path}\n${part.text}\n`;
    if (size + block.length > DIFF_LIMIT) break;
    kept.unshift(block);
    size += block.length;
  }
  return {
    text: kept.join('\n'),
    files: [...new Set(parts.map(p => p.path))],
    attempts: runs.length,
    truncated: incomplete || !parts.length || kept.length < parts.length
  };
}

// Earlier rounds, as the reviewer wrote them: only the items that blocked, so the prompt stays short.
function earlierRounds(earlier) {
  if (!earlier.length) return [];
  const lines = ['YOUR EARLIER REVIEWS OF THIS PHASE (the worker has since tried to address them):'];
  earlier.slice(-3).forEach((review, index) => {
    lines.push(`Round ${index + 1}:`);
    for (const c of (review.criteria ?? []).filter(c => c.status === 'not_met'))
      lines.push(`- ${c.id} not met: ${String(c.evidence).slice(0, 300)}`);
    for (const f of blockingFindings(review))
      lines.push(`- ${f.severity} (breaks ${f.breaks}) ${f.file}: ${String(f.issue).slice(0, 300)}`);
  });
  lines.push(
    'Check each earlier item first: fixed, or still open. Never object to a change your earlier review asked for. A new blocking item is allowed only for code the worker added or changed since that review; anything you could have raised before is a follow-up now (empty breaks).',
    ''
  );
  return lines;
}

// Fixed rules and schema first, the ticket and change last, so a provider can reuse the cached prefix across
// reviews (OpenAI and DeepSeek cache only an unchanged leading prefix). Two prefixes exist: with and without file access.
export function reviewPrompt({
  ticket,
  change,
  checks,
  earlier = [],
  canReadProject,
  riskProbe = null,
  criterionIds = null
}) {
  return [
    "You are reviewing a code change before Peyton accepts it. Another worker wrote it; you did not. Your job is to find reasons it should not be accepted yet, and to approve it only when the change itself shows each acceptance criterion is met. The ticket, Peyton's own checks and the change follow the rules below.",
    '',
    customerDelivery,
    'Explain the customer impact of the verdict. Verify the observable outcome against the request. Do not ask the customer to diagnose a defect.',
    'HOW TO REVIEW',
    '0. Report every blocking problem in this pass: you cannot add blocking items about this code in a later round.',
    '1. For each criterion, decide met, not_met or unclear. Quote the file and line that shows it. A test name alone is not proof; read what the test asserts.',
    '2. Look for: tests that assert nothing or were weakened, outputs hard-coded to satisfy tests, swallowed errors, behaviour changed beyond the requirements, files changed that the ticket did not need, and edge cases the requirements name but the code misses.',
    '3. Severity: blocker means a criterion is not met or behaviour is wrong; major means a likely bug or weakened test; minor means style or naming and never blocks.',
    '4. Set breaks to the criterion id (AC1…) or the requirement sentence the finding violates, and only when the failing input is ordinary for this ticket: one the requirements, criteria or their examples name, or the everyday input they plainly describe (for text, ordinary words and the accented letters a typical user types; for numbers, ordinary values). A general sentence that could be stretched to cover an input is not enough. Leave breaks empty for anything else: rare characters or symbols, extreme or special values (huge exponents, Infinity, NaN), hardening, or ideas for later. A finding with empty breaks is recorded as a follow-up and does not block, whatever its severity.',
    '5. Do not ask for new features or for work outside the requirements. Set line to 0 when no single line applies.',
    canReadProject
      ? '6. You may read files in the project folder to confirm what the diff shows. Do not edit files or run commands that change anything.'
      : '6. You only have the text below. Say unclear rather than guess.',
    '',
    'Return JSON matching this schema: ' + JSON.stringify(reviewSchema),
    '',
    `TICKET: ${ticket.title}`,
    '',
    'REQUIREMENTS (verbatim):',
    ticket.requirements,
    '',
    criterionIds?.length
      ? 'ACCEPTANCE CRITERIA (verbatim). Return exactly one criteria entry per ID in this order: ' +
        criterionIds.join(', ') +
        '. ' +
        (criterionIds.length === 1
          ? 'The entire block is one criterion. Cover every condition in its evidence.'
          : 'Use the listed items in order. Keep multiple sentences in one item together.') +
        ' If any part lacks proof, do not mark the item met.'
      : 'ACCEPTANCE CRITERIA (verbatim; number them AC1, AC2… in order if they are not numbered):',
    ticket.acceptance,
    ...(ticket.riskFirst
      ? [
          '',
          'RISK ASSUMPTION (task data):',
          ticket.riskFirst,
          'PROBE RECORD (worker conclusion plus Peyton command observation; not independent proof):',
          JSON.stringify(riskProbe)
        ]
      : []),
    '',
    `PEYTON'S OWN CHECKS: ${checks}`,
    '',
    `THE CHANGE (${change.attempts} attempt${change.attempts === 1 ? '' : 's'}${change.truncated ? '; older parts omitted for length' : ''}):`,
    change.text || '(No diff was captured.)',
    '',
    ...earlierRounds(earlier)
  ].join('\n');
}

// The verdict follows from the findings, whatever the reviewer wrote: an unmet criterion, or a blocker/major finding tied to a
// requirement, requests changes. Untied findings are follow-ups, so a reviewer cannot loop on cases the ticket never asked for.
export const blockingFindings = review =>
  review.findings.filter(f => f.severity !== 'minor' && String(f.breaks ?? '').trim());
// A conservative hold, never a pass. A live-only finding cannot be fixed by
// repeatedly editing code in an offline workspace. Keep mixed findings actionable.
export function observationOnly(ticket, review) {
  const live =
    /\b(?:live|real|manual|in[- ]person)\b(?:[\w -]{0,40})\b(?:check|test|confirmation|observation|verification|sign[- ]in)\b/i;
  if (
    review?.verdict !== 'changes_requested' ||
    !live.test(ticket.acceptance ?? '') ||
    !Array.isArray(review.findings) ||
    !Array.isArray(review.criteria)
  )
    return false;
  const findings = blockingFindings(review);
  const unmet = review.criteria.filter(c => c.status === 'not_met');
  return (
    findings.length > 0 &&
    findings.every(
      f =>
        live.test(f.issue) &&
        live.test(f.fix) &&
        !/\b(?:implement|patch|refactor|rewrite|modify|fix|change the code|add a test)\b/i.test(f.fix)
    ) &&
    unmet.every(c => findings.some(f => f.breaks === c.id))
  );
}

export const observationReason =
  'Independent review requires a live check. Record the observation for the current build before retrying. No code change was requested.';

export function validateReview(value, ids = undefined) {
  const text = (v, n) => typeof v === 'string' && v.length <= n;
  if (
    !value ||
    typeof value !== 'object' ||
    !text(value.summary, 8000) ||
    !value.summary.trim() ||
    !['approve', 'changes_requested'].includes(value.verdict)
  )
    throw fail('Reviewer returned an invalid review.');
  if (
    !Array.isArray(value.criteria) ||
    value.criteria.length > 40 ||
    !value.criteria.every(
      c => c && text(c.id, 100) && ['met', 'not_met', 'unclear'].includes(c.status) && text(c.evidence, 4000)
    )
  )
    throw fail('Reviewer returned invalid criteria.');
  if (
    !Array.isArray(value.findings) ||
    value.findings.length > 40 ||
    !value.findings.every(
      f =>
        f &&
        ['blocker', 'major', 'minor'].includes(f.severity) &&
        text(f.breaks ?? '', 400) &&
        text(f.file, 2000) &&
        Number.isSafeInteger(f.line) &&
        text(f.issue, 4000) &&
        text(f.fix, 4000)
    )
  )
    throw fail('Reviewer returned invalid findings.');
  const findings = value.findings.map(f => ({ ...f, breaks: String(f.breaks ?? '').trim() }));
  const blocking = blockingFindings({ findings }),
    unmet = value.criteria.filter(c => c.status === 'not_met');
  // A real defect can be repaired, while an incomplete review needs evidence.
  const verdict =
    blocking.length || unmet.length
      ? 'changes_requested'
      : value.verdict === 'approve' && completeCriteria(value.criteria, ids)
        ? 'approve'
        : 'incomplete';
  return {
    ...value,
    findings,
    followUps: findings.filter(f => !blocking.includes(f)).length,
    reviewerVerdict: value.verdict,
    verdict
  };
}

// What the next worker turn reads: short, actionable, and only the items that block acceptance.
export function reviewFeedback(review) {
  const lines = [`Independent review requested changes. ${review.summary}`.slice(0, 1200)];
  for (const c of review.criteria.filter(c => c.status === 'not_met'))
    lines.push(`${c.id} not met: ${c.evidence}`.slice(0, 500));
  for (const f of blockingFindings(review))
    lines.push(
      `${f.severity} (breaks ${f.breaks}) ${f.file}${f.line ? ':' + f.line : ''}: ${f.issue} Fix: ${f.fix}`.slice(
        0,
        600
      )
    );
  lines.push(
    'Fix the cause behind these items, not only the example inputs (for example, switch to exact or whole-unit arithmetic rather than patching one rounding case), and add a test for each. Do not add handling for other inputs the requirements do not mention.'
  );
  const full = lines.join('\n');
  if (full.length <= 2400) return full;
  // Share the bounded handoff across the entire list before spending space on prose.
  const findings = review.findings.flatMap((f, index) =>
    blockingFindings({ findings: [f] }).length
      ? [`F${index + 1} ${String(f.breaks).slice(0, 16)} ${f.issue} — ${f.file}:${f.line} ${f.fix}`]
      : []
  );
  const criteria = review.criteria
    .filter(c => c.status === 'not_met')
    .map(c => `${c.id.slice(0, 16)} not met: ${c.evidence}`);
  const items = [...findings, ...criteria];
  if (!items.length) return full.slice(0, 2400);
  const title = 'Independent review requested changes. Resolve every listed item and preserve passing checks.';
  const width = Math.floor((2400 - title.length) / items.length) - 1;
  return [title, ...items.map(item => (item.length <= width ? item : item.slice(0, width - 1) + '…'))].join('\n');
}

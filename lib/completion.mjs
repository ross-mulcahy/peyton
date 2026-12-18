import { stepCriteria } from './build-steps.mjs';
import { createHash } from 'node:crypto';
import { verificationStamp, changedFiles } from './autonomy.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { sameCheck } from './native-evidence.mjs';
import { fail } from './store.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Only the owner's profile can map a complete, exact line of acceptance
// text to a named assertion. A model claim never creates this mapping.
export function acceptanceRules(rules, commands) {
  if (rules === undefined) return {};
  if (!Array.isArray(rules) || !rules.length || rules.length > 100) throw fail('Use 1–100 acceptance checks.');
  const used = new Set();
  return {
    acceptanceChecks: rules.map(r => {
      if (
        !r ||
        typeof r.criterion !== 'string' ||
        !r.criterion.trim() ||
        r.criterion.length > 2000 ||
        used.has(r.criterion.trim()) ||
        !Array.isArray(r.checks) ||
        !r.checks.length ||
        r.checks.length > 8 ||
        !r.checks.every(name => commands.filter(c => c.kind === 'test' && c.name === name).length === 1)
      )
        throw fail('Match each unique acceptance line to named project tests.');
      used.add(r.criterion.trim());
      return { criterion: r.criterion.trim(), checks: [...new Set(r.checks)] };
    })
  };
}

// Use after rechecking the file fingerprints. Store identifiers and missing
// assertions only. Observations from a different build remain historical.
export function completionRecord(ticket, project, runs, check) {
  const relevant = runs.filter(r => r.ticketId === ticket.id && r.revision === ticket.revision);
  const edit = relevant.findLast(r => r.type === 'execute' && changedFiles(r));
  const review = relevant.findLast(r => r.type === 'review');
  const stamp = verificationStamp(ticket, relevant);
  const source = check?.report?.source?.sha256,
    targets = check?.report?.targets?.sha256;
  const fresh = !!(
    source &&
    targets &&
    sameCheck(check, project, ticket) &&
    check.id === relevant.findLast(r => r.type === 'verification')?.id &&
    check.context.ticket?.acceptance === ticket.acceptance &&
    check.context.ticket?.requirements === ticket.requirements &&
    check.report.checks.length &&
    check.report.checks.every(c => c.passed === true) &&
    (!edit || (check.postBuild?.buildRunId ?? check.recoveryOf) === edit.id)
  );
  const approved =
    fresh &&
    stamp?.checksRunId === check.id &&
    stamp.buildRunId === edit?.id &&
    stamp.reviewRunId === review?.id &&
    !review.reviewOf?.truncated &&
    review.reviewOf?.buildRunIds?.includes(edit.id) &&
    relevant.indexOf(review) > relevant.indexOf(check);
  const checks = fresh ? check.report.checks : [];
  const qa = checks.find(c => c.kind === 'independent-qa');
  const cases = ticket.qaDefect?.caseIds ?? [];
  const required =
    review?.reviewOf?.steps || edit?.unit
      ? stepCriteria(ticket, project.testProfile)
      : (ticket.acceptance ?? '')
          .split(/\r?\n/)
          .map(x => x.trim())
          .filter(Boolean);
  const rows = required.map((text, index) => {
    const rule = project.testProfile?.acceptanceChecks?.find(r => r.criterion === text);
    const names = rule?.checks ?? [];
    const missing = names.filter(
      name => !checks.some(c => c.kind === 'test' && c.name === name && c.passed && c.tests?.status === 'observed')
    );
    const observations = review?.review?.criteria?.filter(c => c.id === 'AC' + (index + 1)) ?? [];
    const reviewed =
      approved && observations.length === 1 && observations[0].status === 'met' && observations[0].evidence?.trim();
    // Only the exact built-in QA contract can be discharged by the host QA pack.
    const hostQA =
      cases.length &&
      qa?.passed &&
      cases.every(id => qa.cases?.includes(id)) &&
      text ===
        'The independent regression checks must pass on the corrected candidate. Preserve all earlier passing checks. No external actions.';
    const met = names.length > 0 ? !missing.length : hostQA || reviewed;
    return {
      id: 'AC' + (index + 1),
      criterion: hash(text),
      state: met ? 'met' : 'unverified',
      evidence: met ? (names.length ? 'host' : hostQA ? 'qa' : 'review') : null,
      checks: names,
      missing
    };
  });
  const gates = [];
  if (!fresh) gates.push('current checks');
  if (!approved)
    gates.push(review?.review?.verdict === 'changes_requested' ? 'requested changes' : 'independent review');
  if (cases.length && (!qa?.passed || !cases.every(id => qa.cases?.includes(id)))) gates.push('independent QA');
  if (
    ticket.liveConfirmation ||
    ticket.appConnector ||
    ticket.executionBlocker ||
    ticket.loopGuard ||
    ticket.questions.some(q => !q.answer) ||
    reviewUnresolved(ticket)
  )
    gates.push('pending decision or access');
  // A review can narrow an assessment but cannot substitute for a fresh
  // host receipt or an owner observation on a different artifact.
  if (
    ticket.recoveryReceipt?.revision === ticket.revision &&
    ticket.recoveryReceipt.runId !== check?.id &&
    rows.some(r => r.evidence !== 'host')
  )
    gates.push('reconcile earlier evidence with this build');
  if (!rows.length || rows.some(r => r.state !== 'met' || r.evidence === 'review'))
    gates.push('remaining acceptance evidence');
  return {
    revision: ticket.revision,
    plan: hash([ticket.requirements, ticket.acceptance, project.testProfile]),
    buildRunId: edit?.id,
    checksRunId: fresh ? check.id : null,
    source: fresh ? source : null,
    targets: fresh ? targets : null,
    reviewRunId: approved ? review.id : null,
    criteria: rows,
    gaps: gates,
    historicalObservation:
      ticket.recoveryReceipt?.revision === ticket.revision && ticket.recoveryReceipt.runId !== check?.id,
    next: gates[0] ?? 'ready for review'
  };
}

export function focusedRepair(review, sourceRunId) {
  const first = review.findings?.find(f => ['blocker', 'major'].includes(f.severity)) ?? review.findings?.[0];
  return {
    sourceRunId,
    stage: 'reproduce',
    file: first?.file?.slice(0, 240),
    line: first?.line,
    assertion: (first?.breaks || first?.issue || review.summary).slice(0, 800),
    correction: (first?.fix || review.summary).slice(0, 800)
  };
}

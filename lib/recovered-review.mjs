import { nativeContract } from './native-checks.mjs';
import { compose } from './integration.mjs';
import { sameCheck } from './native-evidence.mjs';
import { ticketView } from './ticket-folder.mjs';
import { passingChecks } from './verification.mjs';
import { fail } from './store.mjs';
import { digest } from './blocker-plan.mjs';

// A host receipt can replace missing command evidence, never rewrite the
// worker's claims, excuse other integrity failures or overrule a review.
export function recoveredProof(ticket, build, history, record, spec) {
  const recovery = ticket.recoveryReceipt,
    receipt = record?.receipt,
    claim = build.claimCheck;
  if (
    !recovery?.summary ||
    recovery.revision !== ticket.revision ||
    !spec ||
    recovery.runId !== spec.runId ||
    record?.ticketId !== ticket.id ||
    record.projectId !== ticket.projectId ||
    !receipt?.passed ||
    !receipt.resolved ||
    !receipt.phaseCompleted ||
    receipt.outstanding?.length ||
    receipt.missionId !== recovery.missionId ||
    receipt.sourceRunId !== recovery.previousBlocker?.runId ||
    receipt.summary !== recovery.summary ||
    !ticket.phases.some(p => p.id === recovery.phaseId && p.evidence === receipt.summary) ||
    !build.artifacts?.some(a => a.kind === 'diff' || a.kind === 'file') ||
    !(
      (build.status === 'succeeded' && claim?.passed === true) ||
      (build.status === 'failed' &&
        claim?.passed === false &&
        claim.recorded?.truncated === false &&
        claim.failures?.length &&
        claim.failures.length === claim.mismatches?.length &&
        (!build.failureKind || build.failureKind === 'command_mismatch') &&
        build.testIntegrity?.passed !== false)
    )
  )
    return;
  const after = history.slice(history.indexOf(build) + 1);
  const check = after.findLast(r => r.type === 'verification');
  if (
    !check ||
    check.id !== spec.runId ||
    check.status !== 'succeeded' ||
    !check.report?.passed ||
    check.report.source?.sha256 !== spec.source ||
    check.report.targets?.sha256 !== spec.targets ||
    !(Date.parse(receipt.completedAt) >= Date.parse(check.endedAt)) ||
    after.some(
      r =>
        r.type === 'review' ||
        (['verification', 'execute'].includes(r.type) && !(Date.parse(r.endedAt) <= Date.parse(receipt.completedAt)))
    )
  )
    return;
  return { missionId: receipt.missionId, checksRunId: check.id, contract: digest(spec) };
}

// Recheck the private registration, exact source tree and compiled outputs
// both before sending the diff to review and before recording its verdict.
export async function assertRecoveredCopy(app, ticket, proof) {
  const project = app.store.get('projects', ticket.projectId);
  const spec = nativeContract(app, project, ticket);
  const view = ticketView(project, ticket);
  const verified = await passingChecks(view, ticket, app.store.where('runs', 'ticketId', ticket.id));
  if (
    !spec ||
    digest(spec) !== proof.contract ||
    verified?.runId !== proof.checksRunId ||
    verified.source !== spec.source ||
    verified.targets !== spec.targets ||
    verified.nativeBuild !== spec.build ||
    !sameCheck(app.store.get('runs', spec.runId), view, ticket) ||
    (await compose(view, [])) !== spec.tree
  )
    throw fail('The recovered copy changed. Recheck the source and build before independent review.', 409);
}

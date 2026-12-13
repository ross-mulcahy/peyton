import { passingChecks } from './verification.mjs';

/** Read-only provenance for the checks shown when an owner opens review. */
export async function reviewEvidence(project, ticket, runs) {
  const run = runs
    .filter(run => run.ticketId === ticket.id && run.type === 'verification' && run.revision === ticket.revision)
    .at(-1);
  const base = { ticketId: ticket.id, revision: ticket.revision, updatedAt: ticket.updatedAt, runId: run?.id ?? null };
  if (!run) return { ...base, status: 'none', message: 'No automated check report is saved for this revision.' };
  if (run.status === 'running')
    return {
      ...base,
      status: 'pending',
      message: 'Automated checks are still running. No passing result is established yet.'
    };
  if (!run.report)
    return {
      ...base,
      status: 'unknown',
      message: 'No saved verification report establishes a passing result for these checks.'
    };
  if (run.status !== 'succeeded' || !run.report?.passed)
    return {
      ...base,
      status: 'unverified',
      message: 'The latest automated checks did not pass. Earlier passing reports do not replace them.'
    };
  if (!project.path || !run.report.source?.sha256 || !run.report.targets?.sha256)
    return {
      ...base,
      status: 'unknown',
      message: 'The saved report does not establish a match to the current source and build.'
    };
  const sameProfile =
    run.context?.project?.path === project.path &&
    JSON.stringify(run.context?.project?.testProfile) === JSON.stringify(project.testProfile);
  const current = sameProfile && (await passingChecks(project, ticket, runs));
  return {
    ...base,
    status: current ? 'current' : 'unverified',
    message: current
      ? 'Saved automated checks match the current source and build files. This is not live-account verification or owner acceptance.'
      : 'Saved checks do not establish that the current source, build and test configuration are the ones checked. Recheck before relying on them.'
  };
}

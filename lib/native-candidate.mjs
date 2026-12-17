import { workflowState } from './ai-efficiency.mjs';

export function restrictedWorker(worker) {
  const scope = worker?.context?.project;
  return scope?.localWorkers === true && Array.isArray(scope.permissions) && scope.permissions.length === 0;
}

// A named build that Peyton has never checked needs provenance from a
// successful editable worker in this exact queue and isolated ticket copy.
export function freshCandidate({ project, ticket, worker, queueId, fingerprint }) {
  const block = ticket?.executionBlocker,
    copy = ticket?.workCopy;
  return Boolean(
    project?.autonomy === 'L4' &&
    project.isolation === 'ticket' &&
    copy?.status === 'active' &&
    copy.path === project.path &&
    copy.folder === project.projectFolder &&
    copy.path !== copy.folder &&
    project.folderAccess?.mode === 'read-write' &&
    project.folderAccess.path === project.path &&
    worker?.id &&
    worker.id === block?.runId &&
    worker.ticketId === ticket.id &&
    worker.projectId === project.id &&
    worker.revision === ticket.revision &&
    worker.phaseId === block.phaseId &&
    block.revision === ticket.revision &&
    worker.queueId === queueId &&
    queueId &&
    worker.status === 'succeeded' &&
    worker.type === 'execute' &&
    worker.allowEdits === true &&
    worker.result?.outcome === 'blocked' &&
    worker.claimCheck?.passed === true &&
    worker.testIntegrity?.passed === true &&
    (worker.activityLedger?.files?.length || worker.artifacts?.some(a => a.kind === 'diff')) &&
    worker.context?.project?.path === copy.path &&
    worker.context.project.projectFolder === copy.folder &&
    worker.context?.ticket?.workCopy?.path === copy.path &&
    JSON.stringify(worker.context.project.testProfile) === JSON.stringify(project.testProfile) &&
    fingerprint &&
    block.fingerprint ===
      workflowState(ticket, restrictedWorker(worker) ? { ...project, permissions: [] } : project, fingerprint)
  );
}

export const isProjectIdea = capture =>
  capture.intent === 'project' || (capture.source?.type === 'icloud' && !capture.ticketId);
export const isPendingCapture = capture => !capture.ticketId && !capture.createdProjectId;

// Keep import receipts unchanged so old Shortcut files and copied files stay deduplicated.
// Previously converted tickets keep their original project and ticket relationships.
export function upgradeCloudCapture(capture) {
  if (
    capture.source?.type !== 'icloud' ||
    capture.ticketId ||
    capture.createdProjectId ||
    (capture.intent === 'project' && !capture.projectId)
  )
    return capture;
  return {
    ...capture,
    intent: 'project',
    projectId: null,
    proposedProjectName: capture.source.projectHint || '',
    source: { ...capture.source, warning: '' }
  };
}

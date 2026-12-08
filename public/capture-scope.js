export const pendingIdea = capture => !capture.ticketId && !capture.createdProjectId;
export const projectIdea = capture =>
  capture.intent === 'project' || (capture.source?.type === 'icloud' && !capture.ticketId);
export const currentProject = state =>
  state.data.projects.find(project => project.id === state.projectId && project.workspace === state.workspace) ?? null;
export const scopedCaptures = state =>
  (state.data.captures ?? []).filter(
    capture => capture.workspace === state.workspace && (!state.projectId || capture.projectId === state.projectId)
  );

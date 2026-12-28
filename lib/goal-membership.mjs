// A project can join another running build only if Peyton issued both the
// project and its live grant. Never infer authority from a caller's root ID.
export const familyRequest = Symbol('familyRequest');

const eligible = p =>
  p?.workspace === 'personal' &&
  p.goalSelfHosted === true &&
  p.goalProject === true &&
  p.goalWeb === true &&
  p.goalPersistent === true &&
  p.goalApi === true &&
  !p.goalCloud &&
  !p.goalHandedOff &&
  !p.deletedAt &&
  !p.restoredAt;

export function managedFamily(store, project) {
  const root = project?.goalFamilyId;
  if (
    !root ||
    !eligible(project) ||
    !project.localWorkers ||
    project.isolation !== 'ticket' ||
    project.autonomy !== 'L3' ||
    !Number.isSafeInteger(project.goalWorkerCap) ||
    project.goalWorkerCap < 1
  )
    return null;
  try {
    const state = store.get('local_settings', 'goal-care:' + root);
    if (!state || state.handedOff) return null;
    if (root === project.id)
      return !project.previousProjectId && state.initialWorkers === project.goalWorkerCap ? root : null;
    if (
      state.followUpId !== project.id ||
      state.projectId !== project.previousProjectId ||
      state.grant?.workers !== project.goalWorkerCap
    )
      return null;
    const visited = new Set();
    let child = project;
    while (child.previousProjectId) {
      if (visited.has(child.id)) return null;
      visited.add(child.id);
      const parent = store.get('projects', child.previousProjectId);
      const receipt = store.get('local_settings', 'autopilot:' + parent.id);
      if (
        !eligible(parent) ||
        receipt?.projectId !== parent.id ||
        receipt.status !== 'finished' ||
        !receipt.runId ||
        !receipt.delivery?.hash ||
        child.initialTree !== receipt.delivery.hash
      )
        return null;
      child = parent;
    }
    return child.id === root ? root : null;
  } catch {
    return null;
  }
}

// Check missions between turns as well as running controllers. Ordinary
// autopilots, restored projects and unresolved evidence stay exclusive.
export function managedMissions(store) {
  const roots = new Set();
  for (const s of store.all('local_settings')) {
    if (!s.id.startsWith('autopilot:') || s.status !== 'running') continue;
    if (!s.goalRunId || !s.limits?.localWorkers || !s.limits.subscriptionOnly || s.ownerStopped) return null;
    try {
      const root = managedFamily(store, store.get('projects', s.projectId));
      if (!root || roots.has(root)) return null;
      roots.add(root);
    } catch {
      return null;
    }
  }
  return roots;
}

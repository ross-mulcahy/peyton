import { reviewApplies } from './code-review.mjs';
import { effectiveFileAccess } from './folder-access.mjs';
import { nextUnit } from './implementation-unit.mjs';
import { retryBudgetHold, workerProject } from './mission-budget.mjs';
import { capabilities } from './providers.mjs';
import { ticketView } from './ticket-folder.mjs';
import { selectedScreenshots } from './ticket-images.mjs';
import { checksAfterBuild } from './verification.mjs';

// The queue forecasts the same work that the runner reconstructs under its
// launch lock. Neither a client nor a queued job can supply a repair budget.
export function dispatchUnit(store, mission, project, ticket, phase, history, input, provider, allowEdits) {
  if (
    mission?.offlineRecovery &&
    allowEdits &&
    !input.retryOf &&
    capabilities(provider).localFiles &&
    capabilities(provider).billing === 'subscription' &&
    checksAfterBuild(project, phase, ticket) &&
    !selectedScreenshots(ticket).length &&
    !input.projectOperation &&
    reviewApplies(store, { workspace: project.workspace, provider, allowEdits, phase, changedFiles: 1 })
  )
    return nextUnit(mission, project, ticket, phase, history);
}

export function dispatchHold(store, mission, project, ticket, phase, input) {
  if (
    mission?.status !== 'running' ||
    mission.level !== 'L4' ||
    !['execute', 'review', 'decision'].includes(input.type)
  )
    return '';
  const view = workerProject(mission, ticket.id, ticketView(project, ticket));
  const { allowEdits } = effectiveFileAccess({ type: input.type, provider: input.provider, project: view, input });
  const runs = store.all('runs');
  const unit = dispatchUnit(store, mission, view, ticket, phase, runs, input, input.provider, allowEdits);
  return retryBudgetHold(mission, runs, ticket, phase.id, input.type, { unit, building: allowEdits });
}

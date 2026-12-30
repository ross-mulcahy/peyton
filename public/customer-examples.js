// The ordered suite is shared by the host and the history view. Do not
// reinterpret old receipts, including a repeated legacy third check.
export function customerTasks(row) {
  if (!row.product) return [];
  const current = [row.product.outcome, ...(row.product.alternative ? [row.product.alternative] : [])];
  if (!row.retainedOutcomes) return row.protectedOutcome ? [...current, row.protectedOutcome] : current;
  return distinctExamples([...current, ...row.retainedOutcomes]);
}

function distinctExamples(tasks) {
  return [...new Map(tasks.map(task => [JSON.stringify(task), task])).values()];
}

// Old feedback releases did not store their entire suite. Follow only
// their actual parents, stopping at the first complete snapshot. This
// recovers examples for future work without changing a historical receipt.
export function examplesForUpdate(history, delivery) {
  const local = new Map(
    history
      .filter(
        row =>
          row.projectId === delivery.projectId &&
          row.workspace === delivery.workspace &&
          row.provider === delivery.provider
      )
      .map(row => [row.id, row])
  );
  const tasks = [];
  let row = delivery;
  while (row) {
    tasks.push(...customerTasks(row));
    if (row.retainedOutcomes) break;
    const parent = row.repairOf ?? row.feedbackFor ?? row.ownership?.parent;
    if (!parent) break;
    local.delete(row.id);
    row = local.get(parent);
    if (!row || !['delivered', 'withdrawn'].includes(row.status)) return null;
  }
  return distinctExamples(tasks);
}
// Minutes after local midnight, shared by approval and the private browser.
export const calendarMinutes = (remaining, screen) =>
  remaining > 1 ? 23 * 60 + 30 : remaining === 1 ? 30 : (screen === 'mobile' ? 16 : 9) * 60;

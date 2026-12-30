import { randomUUID } from 'node:crypto';

// Each service has its own short-lived copy. Only a scoped, local preview
// request receives the comparison and receipt. Neither belongs in a goal.
const workspaces = new WeakMap();
export function displayPreviews(store) {
  if (workspaces.has(store)) return workspaces.get(store);
  const pending = new Map();
  function discard(id) {
    clearTimeout(pending.get(id)?.timer);
    pending.delete(id);
  }
  function current(row) {
    const entry = pending.get(row.id);
    if (entry && entry.proposal === row.displayReview?.proposal && entry.expires > Date.now()) return entry;
  }
  const previews = {
    remember(id, proposal, comparison) {
      discard(id);
      const ttl = 15 * 60 * 1000;
      const timer = setTimeout(() => discard(id), ttl).unref();
      pending.set(id, { proposal, comparison, expires: Date.now() + ttl, timer });
    },
    open(row) {
      const entry = current(row);
      if (!entry) return null;
      entry.receipt ??= randomUUID();
      return { ...entry.comparison, receipt: entry.receipt };
    },
    reviewed(row, receipt) {
      return !!receipt && current(row)?.receipt === receipt;
    },
    discard,
    close() {
      for (const id of pending.keys()) discard(id);
    }
  };
  workspaces.set(store, previews);
  return previews;
}

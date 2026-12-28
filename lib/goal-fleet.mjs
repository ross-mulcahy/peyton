import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { goalWorkerLimit } from './goal-plan.mjs';
import { goalWorkerStatus } from './goal-worker.mjs';

const GiB = 2 ** 30;
// A configured alias may still be cold, unreachable or unsuitable for a
// ticket. Only confirmed transfers can make room for another controller.
const delegated = new WeakSet();
const returning = new WeakSet();

// Only the coordinator's import callback can attach this evidence. Do not
// infer placement from a provider's text, result payload or progress events.
export function importReceipt(candidate, tree) {
  if (
    !candidate ||
    typeof tree !== 'string' ||
    !/^[a-f0-9]{64}$/.test(tree) ||
    candidate.hash !== tree ||
    !Number.isSafeInteger(candidate.worker) ||
    candidate.worker < 1 ||
    candidate.worker > goalWorkerLimit ||
    typeof candidate.recovered !== 'boolean'
  )
    return;
  return { worker: candidate.worker, recovered: candidate.recovered, hash: tree };
}

export function reviewedImport(history, stamp) {
  const edit = history.find(r => r.id === stamp.buildRunId);
  if (
    edit?.type !== 'execute' ||
    edit.status !== 'succeeded' ||
    edit.goalChange?.after !== stamp.tree ||
    edit.goalChange?.before === stamp.tree
  )
    return;
  return importReceipt(edit.privateImport, stamp.tree);
}

export function localCapacity() {
  try {
    const cores = os.availableParallelism(),
      total = os.totalmem(),
      available = process.availableMemory();
    if (![cores, total, available].every(Number.isSafeInteger)) return 1;
    return Math.max(
      1,
      Math.min(goalWorkerLimit, cores - 1, Math.floor(total / (2 * GiB)), Math.floor(available / GiB) - 1)
    );
  } catch {
    return 1;
  }
}

function occupied(app) {
  let offloaded = 0,
    waiting = 0;
  for (const controller of app?.active?.values?.() ?? []) {
    if (delegated.has(controller)) offloaded++;
    else if (returning.has(controller)) waiting++;
  }
  return { offloaded, waiting };
}

// Grants and token shares anticipate healthy workers. Actual dispatch
// always starts in a local slot, even for a request likely to go abroad.
export function fleetCapacity(app) {
  const local = localCapacity(),
    { offloaded } = occupied(app);
  const status = goalWorkerStatus();
  const forecast = Math.max(offloaded, status.configured - status.cooling);
  return { local, offloaded, ...status, workers: Math.min(goalWorkerLimit, local + forecast) };
}
export function dispatchCapacity(app) {
  return Math.min(goalWorkerLimit, localCapacity() + occupied(app).offloaded);
}

// Placement is a private callback on the provider request, never worker
// output or stored event text. Do not lose the abort or token reservation.
export function workerPlacement(app, run, controller) {
  let remote = false,
    returned = false;
  const onRemote = flag => {
    if (flag === true) {
      if (remote || controller.signal.aborted || app.active.get(run.id) !== controller) return;
      remote = true;
      delegated.add(controller);
      app.queue.kick();
    } else if (remote) {
      remote = false;
      returned = true;
      delegated.delete(controller);
    }
  };
  async function enter() {
    if (!returned) return;
    // A correction after returning from SSH can fall back to a local model.
    // Wait without counting other returning turns as local workers.
    returning.add(controller);
    try {
      for (;;) {
        controller.signal.throwIfAborted();
        const { offloaded, waiting } = occupied(app);
        if (app.active.size - offloaded - waiting < localCapacity() && !app.startingRun) break;
        await wait(100, undefined, { signal: controller.signal });
      }
      returned = false;
    } finally {
      returning.delete(controller);
    }
  }
  return { onRemote, enter };
}

import { customerProfile, suiteId, outcomeCheck } from '../customer-outcome.mjs';
import { createHash } from 'node:crypto';
import { inspectRelease } from '../hosted-recovery.mjs';
import { privateCheckHost } from '../goal-deployment.mjs';
import { parseJourney } from '../goal-browser.mjs';
import { runBrowserChecks } from '../browser-verification.mjs';

export const journeyFailure = reason => /^journey:(desktop|mobile):([1-9]|[1-8][0-9]|9[0-6])$/.exec(reason);

// The browser only sees immutable served bytes and disposable data. Even a
// successful save step must never reach the production database or credentials.
export async function inspectPrivateRelease(release, tracking, signal) {
  const fault = await inspectRelease(release);
  if (fault || !tracking?.journeySource) return fault;
  const reason = await replayJourney(release, tracking, signal);
  if (reason || tracking.release !== release.hash || (!tracking.outcomeDigest && !tracking.outcome)) return reason;
  return replayCustomer(release, tracking, signal);
}

export async function replayCustomer(release, tracking, signal, run = runBrowserChecks) {
  if (tracking.additional !== undefined && !Array.isArray(tracking.additional))
    throw Error('Customer outcome receipt changed.');
  const tasks = [tracking.outcome, ...(tracking.additional ?? [])];
  if (
    !tracking.outcome ||
    !tracking.release ||
    tracking.release !== release.hash ||
    suiteId(tasks) !== tracking.outcomeDigest
  )
    throw Error('Customer outcome receipt changed.');
  for (const [index, task] of tasks.entries()) {
    signal.throwIfAborted();
    const fault = await replayTask(release, task, signal, run);
    if (fault) return index === 0 ? fault : fault + ':' + (index + 1);
  }
  return null;
}
async function replayTask(release, task, signal, run) {
  const config = customerProfile(task);
  const files = new Map(
    [...release.files].map(([path, [contentType, base64]]) => [
      path,
      { contentType, body: Buffer.from(base64, 'base64') }
    ])
  );
  const result = await run(config, {
    signal,
    monitorOnly: true,
    healthProbe: true,
    requireOutcome: true,
    exactOutcome: true,
    onEvent: () => {},
    root: '',
    output: '',
    webRoot: 'web',
    launch: undefined,
    serve: async () => privateCheckHost(files)
  });
  signal.throwIfAborted();
  if (outcomeCheck(task, result).passed) return null;
  const missed = result.checks.find(c => c.missedStep);
  if (
    missed &&
    ['desktop', 'mobile'].every(name =>
      result.viewports.some(
        v => v.name === name && (v.passed || result.checks.some(c => c.viewport === name && c.missedStep))
      )
    )
  )
    return 'customer:' + missed.viewport + ':' + missed.missedStep;
  throw Error('Customer task could not be verified.');
}

export async function replayJourney(release, { journeySource, journey }, signal, run = runBrowserChecks) {
  if (
    typeof journeySource !== 'string' ||
    Buffer.byteLength(journeySource) > 65536 ||
    createHash('sha256').update(journeySource).digest('hex') !== journey
  )
    throw Error('Monitoring journey changed.');
  const config = parseJourney(journeySource);
  const files = new Map(
    [...release.files].map(([path, [contentType, base64]]) => [
      path,
      { contentType, body: Buffer.from(base64, 'base64') }
    ])
  );
  const result = await run(config, {
    signal,
    monitorOnly: true,
    healthProbe: true,
    onEvent: () => {},
    root: '',
    output: '',
    webRoot: 'web',
    launch: undefined,
    serve: async () => privateCheckHost(files)
  });
  signal.throwIfAborted();
  if (result.passed && result.viewports.length === 2 && result.viewports.every(v => v.passed)) return null;
  const missed = result.checks.find(c => c.missedStep);
  if (
    missed &&
    result.viewports.length === 2 &&
    result.viewports.every(v => v.passed || result.checks.some(c => c.viewport === v.name && c.missedStep))
  ) {
    const reason = 'journey:' + missed.viewport + ':' + missed.missedStep;
    if (journeyFailure(reason)) return reason;
  }
  // Missing infrastructure, timeouts outside steps and unrecognized failures
  // are not evidence that the released application needs a code change.
  throw Error('Private journey could not be verified.');
}

export function healthFields(record, health, reconnecting = false) {
  const { status, at } = health;
  const unavailable = status === 'unavailable';
  const consecutive = unavailable ? Math.min(8, (record.unavailableCount ?? 0) + 1) : 0;
  const interval =
    status === 'suspect' || status === 'rolled_back'
      ? 15000
      : unavailable
        ? Math.min(300000, 15000 * 2 ** (consecutive - 1))
        : 120000;
  const reconnected = status === 'healthy' && (reconnecting || record.status === 'unavailable');
  const event = {
    at,
    status,
    reason: health.reason ?? null,
    release: health.active ?? null,
    ...(reconnected ? { recovery: 'reconnected' } : {})
  };
  const history = record.healthHistory ?? [];
  const changed =
    reconnected ||
    history.at(-1)?.status !== status ||
    history.at(-1)?.reason !== event.reason ||
    (history.at(-1)?.release ?? null) !== event.release;
  return {
    status,
    checkedAt: at,
    nextCheckAt: new Date(Date.parse(at) + interval).toISOString(),
    unavailableCount: consecutive,
    healthHistory: changed ? [...history, event].slice(-12) : history,
    updatedAt: new Date().toISOString()
  };
}

// These are synthetic task results, never people, usage or analytics.
// Only count distinct, spaced observations of this exact release.
export function outcomeWatch(record, latest, health, reconnecting = false) {
  if (!latest?.outcomeDigest || !latest.release || !latest.id) return null;
  const old = record.outcomeWatch;
  const same = old?.release === latest.release && old?.objective === latest.id && old?.digest === latest.outcomeDigest;
  const watch = same
    ? { ...old }
    : { release: latest.release, objective: latest.id, digest: latest.outcomeDigest, passed: 0, missed: 0, streak: 0 };
  if (reconnecting) watch.streak = 0;
  if (health.status === 'healthy' && health.active === watch.release) {
    if (!watch.lastPass || Date.parse(health.at) - Date.parse(watch.lastPass) >= 60000) {
      watch.passed++;
      watch.streak++;
      watch.lastPass = health.at;
    }
  } else if (health.status === 'unavailable') {
    watch.streak = 0;
  } else if (
    ['suspect', 'blocked', 'rolled_back'].includes(health.status) &&
    (health.active === watch.release || health.failed === watch.release)
  ) {
    watch.streak = 0;
    if (health.reason?.startsWith('customer:') && health.at !== watch.lastMiss) {
      watch.missed++;
      watch.lastMiss = health.at;
    }
  }
  return watch;
}

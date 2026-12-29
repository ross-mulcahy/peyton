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
  return replayJourney(release, tracking, signal);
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

export function healthFields(record, health) {
  const { status, at } = health;
  const unavailable = status === 'unavailable';
  const consecutive = unavailable ? Math.min(8, (record.unavailableCount ?? 0) + 1) : 0;
  const interval =
    status === 'suspect' || status === 'rolled_back'
      ? 15000
      : unavailable
        ? Math.min(300000, 15000 * 2 ** (consecutive - 1))
        : 120000;
  const event = { at, status, reason: health.reason ?? null, release: health.active ?? null };
  const history = record.healthHistory ?? [];
  const changed =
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

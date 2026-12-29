import { setTimeout as delay } from 'node:timers/promises';

// Retry the disposable browser only, before a page ran. A product failure
// must go back to development, never be retried until it turns green.
export async function resilientBrowser(run, config, options, wait = delay) {
  const recovery = [];
  for (;;) {
    options.signal.throwIfAborted();
    let result;
    try {
      result = await run(config, options);
    } catch (error) {
      if (!['EMFILE', 'ENFILE', 'EAGAIN', 'EBUSY', 'EADDRINUSE'].includes(error.code)) throw error;
      result = {
        passed: false,
        startupFailed: true,
        error: 'Browser resources unavailable.',
        checks: [],
        viewports: [],
        evidenceFiles: []
      };
    }
    options.signal.throwIfAborted();
    if (
      result.startupFailed !== true ||
      result.passed ||
      result.checks?.length ||
      result.viewports?.length ||
      recovery.length === 2
    )
      return recovery.length ? { ...result, recovery } : result;
    const ms = [1000, 4000][recovery.length];
    recovery.push({ at: new Date().toISOString(), delayMs: ms });
    options.onEvent({
      type: 'status',
      text: 'Peyton could not start the browser. Retrying in a fresh session without rebuilding.'
    });
    await wait(ms, undefined, { signal: options.signal });
  }
}

// Change feed: tells listeners (the decision pump and browsers connected to
// /api/events) when the workspace changed, instead of each polling on a timer.
// Writes through the store notify straight away; a slow fallback check covers
// writes made with raw SQL and time-based work such as delayed reviews.
const fallbackMs = 1000,
  heartbeatMs = 25000,
  // Coalesce bursts (a run can report many events a second) into one push.
  pushIntervalMs = 250;

/**
 * @param {{ version: () => number, put: Function, appendRunEvent: Function, atomic: Function }} store
 * @param {{ onChange?: () => void }} [options]
 */
export function createChangeFeed(store, { onChange = () => {} } = {}) {
  /** @type {Set<import('node:http').ServerResponse>} */
  const clients = new Set();
  let version = store.version(),
    scheduled = false,
    lastPushAt = 0,
    pushTimer = null,
    closed = false;
  const write = (res, text) => {
    try {
      res.write(text);
    } catch {
      clients.delete(res);
    }
  };
  const push = () => {
    pushTimer = null;
    lastPushAt = Date.now();
    for (const res of clients) write(res, `event: change\ndata: ${JSON.stringify({ version })}\n\n`);
  };
  const check = () => {
    if (closed) return;
    const current = store.version();
    if (current === version) return;
    version = current;
    onChange();
    if (!clients.size || pushTimer) return;
    pushTimer = setTimeout(push, Math.max(0, lastPushAt + pushIntervalMs - Date.now()));
  };
  const changed = () => {
    if (scheduled || closed) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      check();
    });
  };
  for (const name of ['put', 'appendRunEvent', 'atomic']) {
    const original = store[name];
    store[name] = (...args) => {
      try {
        return original(...args);
      } finally {
        changed();
      }
    };
  }
  const fallback = setInterval(() => {
    check();
    onChange();
  }, fallbackMs);
  fallback.unref();
  const heartbeat = setInterval(() => {
    for (const res of clients) write(res, ': keep-alive\n\n');
  }, heartbeatMs);
  heartbeat.unref();

  return {
    changed,
    /** Streams change notices to one browser until it disconnects. */
    subscribe(req, res, headers) {
      if (closed) {
        res.writeHead(503, headers);
        res.end();
        return;
      }
      res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
      res.write(`retry: 2000\nevent: change\ndata: ${JSON.stringify({ version })}\n\n`);
      clients.add(res);
      req.once('close', () => clients.delete(res));
    },
    clientCount: () => clients.size,
    close() {
      closed = true;
      clearInterval(fallback);
      clearInterval(heartbeat);
      clearTimeout(pushTimer);
      for (const res of clients) res.end();
      clients.clear();
    }
  };
}

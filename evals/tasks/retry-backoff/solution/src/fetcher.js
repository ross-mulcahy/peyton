// load() returns a promise. It sometimes rejects with { transient: true } on a temporary failure.
export async function fetchOnce(load) {
  return load();
}
export async function fetchWithRetry(load, { attempts = 3, baseDelayMs = 100, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await load(); }
    catch (error) {
      if (!error?.transient || attempt >= attempts) throw error;
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
}

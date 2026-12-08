import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchWithRetry } from '../src/fetcher.js';
const flaky = failures => { let calls = 0; const load = async () => { calls++; if (calls <= failures) throw { transient: true, calls }; return 'ok'; }; return { load, calls: () => calls }; };
test('retries transient failures with doubling delays', async () => { const delays = [], f = flaky(2); assert.equal(await fetchWithRetry(f.load, { sleep: async ms => { delays.push(ms); } }), 'ok'); assert.deepEqual(delays, [100, 200]); assert.equal(f.calls(), 3); });
test('gives up after the attempt limit with the last error', async () => { const f = flaky(5); await assert.rejects(fetchWithRetry(f.load, { attempts: 3, sleep: async () => {} }), e => e.calls === 3); assert.equal(f.calls(), 3); });
test('does not retry non-transient errors', async () => { let calls = 0; await assert.rejects(fetchWithRetry(async () => { calls++; throw new Error('bad'); }, { sleep: async () => {} }), /bad/); assert.equal(calls, 1); });
test('custom base delay', async () => { const delays = [], f = flaky(1); await fetchWithRetry(f.load, { baseDelayMs: 7, sleep: async ms => { delays.push(ms); } }); assert.deepEqual(delays, [7]); });

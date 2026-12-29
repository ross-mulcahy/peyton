import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { runBrowserChecks } from '../lib/browser-verification.mjs';
import { customerProfile, outcomeCheck } from '../lib/customer-outcome.mjs';
import { browserSetup } from '../lib/verification.mjs';

const task = {
  task: 'Save a reminder and check it after reload.',
  steps: [
    { action: 'click', testId: 'save', value: '' },
    { action: 'reload', testId: '', value: '' },
    { action: 'text', testId: 'result', value: 'One reminder saved' }
  ]
};

test('a customer reload waits for the save response and still rejects a failed write with the expected text', async t => {
  if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
    return t.skip('Chrome is unavailable.');
  for (const fail of [false, true]) {
    const saved = new WeakSet();
    let writes = 0,
      interrupted = 0;
    const host = {
      url: 'https://trial.invalid/',
      close: async () => {},
      async route(route) {
        const req = route.request();
        const page = req.frame().page();
        if (req.method() === 'PUT') {
          writes++;
          // Simulate the server recording the result before responding.
          // The same text can appear on reload even when the response fails.
          saved.add(page);
          await delay(240);
          return fail ? route.abort('failed') : route.fulfill({ status: 200, json: { revision: 1 } });
        }
        const body =
          '<button data-testid="save" onclick="fetch(\'/api/state\',{method:\'PUT\'}).catch(()=>{})">Save</button><output data-testid="result">' +
          (saved.has(page) ? 'One reminder saved' : 'No saved reminder') +
          '</output>';
        return route.fulfill({ status: 200, contentType: 'text/html', body });
      }
    };
    const result = await runBrowserChecks(customerProfile(task), {
      root: '.',
      webRoot: 'web',
      output: '.',
      serve: async () => host,
      signal: new AbortController().signal,
      onEvent() {},
      exactOutcome: true,
      monitorOnly: true,
      requireOutcome: true
    });
    assert.equal(writes, 2);
    assert.equal(result.viewports.length, 2);
    assert.ok(result.viewports.every(v => v.outcomeStep === 3));
    interrupted = result.viewports.reduce((n, v) => n + v.unexpectedRequests, 0);
    assert.equal(interrupted, fail ? 2 : 0);
    assert.equal(outcomeCheck(task, result).passed, !fail);
  }
});

import { browserSetup } from '../lib/verification.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { replayJourney, healthFields } from '../lib/server/site-monitor.mjs';
const controller = new AbortController();
const journeySource = JSON.stringify({
  steps: [
    { action: 'click', testId: 'run' },
    { action: 'text', testId: 'result', value: 'ready' }
  ]
});
const tracking = { journeySource, journey: createHash('sha256').update(journeySource).digest('hex') };
const release = html => ({ files: new Map([['/index.html', ['text/html', Buffer.from(html).toString('base64')]]]) });
test('journey replay rejects tampering and inconclusive browser failures', async () => {
  const check = (meta, run) => replayJourney(release('ok'), meta, controller.signal, run);
  await assert.rejects(
    check({ ...tracking, journey: 'changed' }, () => assert.fail()),
    /changed/
  );
  await assert.rejects(
    check(tracking, async (_, options) => {
      assert.equal(options.monitorOnly, true);
      const preview = await options.serve();
      assert.equal(preview.url, 'https://check.invalid');
      await preview.close();
      return { passed: false, checks: [], viewports: [], error: 'sensitive' };
    }),
    /could not be verified/
  );
});
test('history keeps twelve transitions, without probe diagnostics or records', () => {
  let record = {};
  for (let i = 0; i < 30; i++)
    record = healthFields(record, {
      at: new Date(i * 1000).toISOString(),
      status: i % 2 ? 'healthy' : 'suspect',
      data: 'private'
    });
  assert.equal(record.healthHistory.length, 12);
  assert.doesNotMatch(JSON.stringify(record), /private/);
});

test(
  'slow controls are allowed to settle and a browser timeout cannot condemn the app',
  { timeout: 100000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const probe = script =>
      replayJourney(
        release(
          `<button data-testid="run" disabled onclick="document.querySelector('output').textContent='ready'">Run</button><output data-testid="result"></output><script>${script}</script>`
        ),
        tracking,
        controller.signal
      );
    assert.equal(await probe("setTimeout(()=>document.querySelector('button').disabled=false,5300)"), null);
    await assert.rejects(probe(''), /could not be verified/);
    await assert.rejects(
      probe("const button=document.querySelector('button');button.disabled=false;button.onclick=()=>{}"),
      /could not be verified/
    );
  }
);
test('a responsive app can boot but fail only its mobile interaction', { timeout: 60000 }, async t => {
  if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
    return t.skip('Chrome is unavailable.');
  const run = value =>
    replayJourney(
      release(
        `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><button data-testid="run" onclick="document.querySelector('output').textContent=${value}">Run</button><output data-testid="result"></output>`
      ),
      tracking,
      controller.signal
    );
  assert.equal(await run("'ready'"), null);
  assert.equal(await run("innerWidth>500?'ready':'unexpected'"), 'journey:mobile:2');
});

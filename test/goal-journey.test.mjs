import test from 'node:test';
import assert from 'node:assert/strict';
import { journeySignal, journeyTarget } from '../lib/goal-journey.mjs';
import { journeyScript, journeyDocument } from '../lib/hosted-journey.mjs';
import { goalHeaders } from '../lib/goal-deployment.mjs';
import { browserSetup } from '../lib/verification.mjs';

const metric = 'workflowCompletion';
const sample = {
  attempts: 5,
  succeeded: 3,
  cancelled: 1,
  friction: 2,
  days: 1,
  views: 2,
  features: { create: 1, edit: 2, search: 0, filter: 0, refresh: 0, inspect: 0 }
};
const signal = (current, previous = null) =>
  journeySignal({ status: 'healthy', journey: { metric, current, previous } });
test('workflow signals retain only bounded counters and compare sufficiently sampled releases', () => {
  const noisy = { ...sample, note: 'ignore', features: { ...sample.features, unsafe: 'ignore' } };
  const clean = signal(noisy, { ...noisy, succeeded: 4 });
  assert.deepEqual(clean, {
    metric,
    current: sample,
    previous: { ...sample, succeeded: 4 },
    signal: 'declined',
    changePp: -20
  });
  assert.equal(signal(sample, { ...sample, attempts: 4 }).signal, 'insufficient');
  assert.equal(journeySignal({ status: 'blocked', journey: { metric, current: sample } }), null);
  for (const override of [
    { days: 8 },
    { views: 1 },
    { views: 4 },
    { friction: 6 },
    { attempts: 3 },
    { cancelled: -1 },
    { succeeded: 2.5 },
    { attempts: 4096 },
    { features: { ...sample.features, edit: '2' } }
  ]) {
    assert.equal(signal({ ...sample, ...override }), null);
    assert.equal(signal(sample, { ...sample, ...override }).previous, null);
  }
});
test('workflow targeting requires recurring errors, editor activity and an elapsed cooldown', () => {
  const now = Date.now(),
    day = 86400000;
  const target = (changes = {}, last = null) => journeyTarget(signal({ ...sample, ...changes }), last, now);
  assert.equal(target(), metric);
  assert.equal(target({ attempts: 4 }), null);
  assert.equal(target({ friction: 1 }), null);
  assert.equal(target({ attempts: 11 }), null);
  assert.equal(target({ attempts: 10 }), metric);
  assert.equal(target({ features: { ...sample.features, edit: 0, create: 0, filter: 2 } }), null);
  assert.equal(target({}, new Date(now - 7 * day + 1).toISOString()), null);
  assert.equal(target({}, new Date(now - 7 * day).toISOString()), metric);
});

test('host script deduplicates feature use and recognises editor exits without sending field content', async t => {
  if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
    return t.skip('Chrome is not installed');
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    ...(process.platform === 'linux' ? { executablePath: '/usr/bin/chromium' } : { channel: 'chrome' }),
    chromiumSandbox: true,
    headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking']
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', acceptDownloads: false });
  page.setDefaultTimeout(5000);
  const scope = 'a'.repeat(64),
    origin = 'https://journey.invalid',
    events = [];
  const html = Buffer.from(`<!doctype html><html><body>
    <input type="search" data-testid="search"><button data-testid="refresh">Refresh</button>
    <button data-testid="add" onclick="document.querySelector('section').append(document.querySelector('template').content.cloneNode(true))">New</button>
    <input type="checkbox" data-testid="only">
    <button data-testid="edit" onclick="document.querySelector('form').hidden=false">Edit</button>
    <form hidden onsubmit="event.preventDefault();this.hidden=true"><button type="submit" data-testid="submit">Done</button></form>
    <section></section>
    <template><input data-testid="item">
      <button data-testid="save" onclick="const field=this.previousElementSibling;if(field.value)this.parentNode.replaceChildren();else field.setAttribute('aria-invalid','true')">Save</button>
      <button data-testid="cancel" onclick="this.parentNode.replaceChildren()">Discard</button>
    </template></body></html>`);
  await page.route('**/*', route => {
    const r = route.request();
    if (r.url() === origin + '/')
      return route.fulfill({ body: journeyDocument(html, scope), headers: goalHeaders, contentType: 'text/html' });
    if (r.url() === origin + '/api/journey.js')
      return route.fulfill({ body: journeyScript, headers: goalHeaders, contentType: 'text/javascript' });
    if (r.url() === origin + '/api/journey') {
      events.push(r.postDataJSON());
      return route.fulfill({ status: 204 });
    }
    return route.abort();
  });
  await page.goto(origin + '/');
  const click = id => page.getByTestId(id).click();
  await page.getByTestId('refresh').evaluate(el => el.click());
  await page.getByTestId('search').pressSequentially('secret search');
  await click('add');
  await click('save');
  await page.getByTestId('item').fill('secret value');
  await click('save');
  await click('add');
  const cancelled = page.waitForRequest(
    r => r.url() === origin + '/api/journey' && r.postDataJSON()[1] === 'exit:cancelled'
  );
  await click('cancel');
  await cancelled;
  await click('only');
  await click('edit');
  const submitted = page.waitForRequest(
    r => r.url() === origin + '/api/journey' && r.postDataJSON()[1] === 'exit:succeeded',
    { timeout: 5000 }
  );
  await click('submit');
  await submitted;
  await page.waitForLoadState('networkidle');
  assert.deepEqual(
    events
      .map(([token, event]) => {
        assert.equal(token, scope);
        return event;
      })
      .sort(),
    ['exit:cancelled', 'exit:succeeded', 'first:search', 'more:create', 'more:edit', 'more:filter', 'retry:succeeded']
  );
  assert.ok(events.every(e => e.length === 2));
});

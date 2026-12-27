import test from 'node:test';
import assert from 'node:assert/strict';
import { journeySignal, journeyTarget, journeyMetric } from '../lib/goal-journey.mjs';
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

test('lookup recovery targets recurring empty results and compares only compatible counters', () => {
  const funnel = {
    lookups: 8,
    empty: 5,
    recovered: 1,
    edits: 3,
    completed: 2,
    validation: 1,
    corrected: 1,
    retries: 1,
    retrySuccess: 1
  };
  const features = { ...sample.features, search: 1 };
  const current = { ...sample, friction: 1, features, funnel };
  const previous = { ...current, funnel: { ...funnel, recovered: 0 } };
  const observed = signal({ ...current, funnel: { ...funnel, query: 'ignore' } }, previous);
  assert.deepEqual(observed.current, current);
  const target = journeyTarget(observed, null, Date.now());
  assert.equal(target, 'lookupRecovery');
  assert.equal(journeyTarget(observed, new Date().toISOString(), Date.now()), null);
  assert.equal(journeyTarget(signal({ ...current, friction: 2 }), null, Date.now()), metric);
  assert.equal(journeyTarget(signal({ ...current, features: sample.features }), null, Date.now()), null);
  assert.equal(journeyTarget(signal({ ...current, funnel: { ...funnel, recovered: 4 } }), null, Date.now()), null);
  assert.equal(journeyMetric(signal(sample), target), null);
  assert.equal(journeyMetric(signal(current, sample), target).signal, 'insufficient');
  assert.equal(journeyMetric(observed, metric).metric, metric);
  assert.deepEqual(journeyMetric(observed, target), { metric: target, signal: 'improved', changePp: 13 });
  for (const override of [
    { lookups: 1 },
    { empty: 10 },
    { recovered: 6 },
    { edits: 5 },
    { completed: 4 },
    { validation: 2 },
    { corrected: 2 },
    { retrySuccess: 2 },
    { retries: '1' },
    { lookups: { toString: null } },
    { lookups: 4096 },
    { retries: 1, retrySuccess: 0 }
  ]) {
    assert.equal(signal({ ...current, funnel: { ...funnel, ...override } }), null, JSON.stringify(override));
  }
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
    <input type="search" data-testid="search" oninput="document.querySelector('.empty').hidden=this.value!=='no match'">
    <div class="empty" hidden>Empty</div><button data-testid="refresh">Refresh</button>
    <button data-testid="add" onclick="document.querySelector('section').append(document.querySelector('template').content.cloneNode(true))">New</button>
    <input type="checkbox" data-testid="only">
    <button data-testid="edit" onclick="document.querySelector('form').hidden=false">Edit</button>
    <form hidden onsubmit="event.preventDefault();this.hidden=true"><input data-testid="keyboard"><button type="submit" data-testid="submit">Done</button></form>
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
  await page.getByTestId('search').fill('no match');
  await page.waitForTimeout(500);
  await page.getByTestId('search').fill('yes');
  await click('add');
  await click('save');
  await page.getByTestId('item').fill('secret value');
  await click('save');
  await click('add');
  const cancelled = page.waitForRequest(
    r => r.url() === origin + '/api/journey' && r.postDataJSON()[1] === 'editor:direct:clear:cancelled'
  );
  await click('cancel');
  await cancelled;
  await click('only');
  await click('edit');
  const submitted = page.waitForRequest(
    r => r.url() === origin + '/api/journey' && r.postDataJSON()[1] === 'editor:found:clear:succeeded',
    { timeout: 5000 }
  );
  await page.getByTestId('keyboard').press('Enter');
  await submitted;
  await page.getByTestId('search').fill('no match');
  await page.waitForTimeout(500);
  await click('refresh');
  await page.waitForLoadState('networkidle');
  assert.deepEqual(
    events
      .map(([token, event]) => {
        assert.equal(token, scope);
        return event;
      })
      .sort(),
    [
      'editor:direct:clear:cancelled',
      'editor:found:clear:succeeded',
      'editor:recovered:both:succeeded',
      'first:search',
      'lookup:empty',
      'more:create',
      'more:edit',
      'more:filter',
      'more:refresh'
    ]
  );
  assert.ok(events.every(e => e.length === 2));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { compareDisplay, hidesAfterTick } from '../lib/server/upgrade-display.mjs';
import { displayPreviews } from '../lib/server/display-previews.mjs';
import { projectHistory } from '../public/project-history.js';
import { browserSetup } from '../lib/verification.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { fixture } from './private-upgrade-fixture.mjs';

const item = (title, due, done) => ({
  item: true,
  words: [title, due],
  checks: [done],
  title: 0,
  due: 1,
  done,
  controls: String(done),
  canonicalWords: [title, due]
});
const finished = item('Take pills', 'Monday', true);
const rent = item('Pay rent', 'Friday', false);
const book = item('Book dentist', 'Tuesday', false);
const saved = [finished, rent, book];
const compare = (brief, rows, before = saved, onComparison) =>
  compareDisplay({ rows: before }, { rows }, { brief, onComparison });

test('an intended filter must hide exactly the requested items, even with repeated labels', () => {
  const hide = 'Hide finished reminders';
  let comparison;
  const summary = compare(hide, [rent, book], saved, data => (comparison = data));
  assert.deepEqual(summary, { kind: 'filter', before: 6, after: 4 });
  assert.deepEqual(comparison.removed, [{ words: finished.words, checks: [true] }]);
  assert.deepEqual(
    comparison.after.map(item => item.words),
    [rent.words, book.words]
  );
  assert.equal(compare(hide, [finished, book]), false);
  assert.equal(compare(hide, [book]), false);
  assert.equal(compare(hide, [book, rent]), false);
  assert.equal(compare(hide, [{ ...rent, controls: 'changed' }, book]), false);
  assert.equal(compare(hide, [book], [finished, book, book]), false);
  assert.equal(compare(hide, [book, book], [finished, book, book]).kind, 'filter');
  assert.equal(compare('Only show active reminders', [rent, book]).kind, 'filter');
  assert.equal(compare('Show only this week', [finished]).uncertain, true);
  for (const brief of ['Do not hide anything', 'Never hide finished reminders', 'Don’t hide finished reminders']) {
    assert.equal(compare(brief, [rent, book]), false);
    assert.equal(hidesAfterTick(brief, true), false);
  }
  assert.equal(hidesAfterTick(hide, true), true);
  assert.equal(hidesAfterTick(hide, false), false);
});

test('protection of saved data and personal reasons do not negate display instructions', () => {
  for (const brief of [
    'Hide finished reminders. Do not delete them.',
    'Hide finished reminders without removing anything.',
    'Hide finished reminders. Never delete anything please.',
    "Hide finished reminders, but don't delete the finished ones.",
    'Hide finished reminders without deleting them from my list.',
    "Hide finished reminders. Don't delete any tasks.",
    'Hide finished reminders without deleting the completed tasks.',
    "Hide finished reminders, but don't remove them from storage.",
    'Hide finished reminders without removing the checked tasks from our database.',
    'Only show pending reminders. Never erase my completed items from the list please.',
    "Hide finished reminders so I don't get distracted.",
    'Only show pending reminders without deleting any saved items.',
    'Please don’t erase my notes, only show unfinished reminders.'
  ]) {
    assert.equal(compare(brief, [rent, book]).kind, 'filter', brief);
    assert.equal(compare(brief, [finished, book]), false, brief);
    assert.equal(hidesAfterTick(brief, true), true, brief);
  }
  for (const brief of [
    'Do not hide finished reminders without removing anything.',
    'Never hide completed reminders. Never delete anything please.',
    "Hide finished reminders, but don't delete the finished ones or change what I see.",
    'Hide finished reminders without removing them from my view.',
    'Hide finished reminders without removing the tasks from the list.',
    'Hide finished reminders without removing them from storage or from my screen.',
    "Hide finished reminders. Don't delete any tasks. Don't hide completed tasks.",
    'Hide reminders without deleting the completed tasks.',
    'Hide reminders. Never delete the finished ones.',
    'Hide finished reminders. Do not remove them from view.',
    'Never delete or hide finished reminders.',
    "I won't hide finished reminders.",
    "Hide finished reminders so I don't see any. Actually, don't hide anything.",
    'Hide finished reminders, except the ones with dates.'
  ]) {
    assert.equal(compare(brief, [rent, book]), false, brief);
    assert.equal(hidesAfterTick(brief, true), false, brief);
  }
  assert.equal(compare('Sort by title A to Z without losing data.', [book, rent, finished]).kind, 'order');
  assert.equal(compare('Do not sort by title A to Z. Do not lose data.', [book, rent, finished]), false);
});

test('a last-saved status is verified without duplicating a hidden item in the comparison', () => {
  const status = { item: false, words: book.words, checks: [] };
  const done = { ...book, checks: [true], done: true };
  let preview;
  const summary = compare(
    'Hide finished reminders',
    [status, rent],
    [status, finished, rent, done],
    value => (preview = value)
  );
  assert.deepEqual(summary, { kind: 'filter', before: 6, after: 2 });
  assert.equal(preview.before.length, 3);
  assert.deepEqual(preview.after, [{ words: rent.words, checks: rent.checks }]);
  assert.equal(preview.removed.length, 2);
  assert.equal(compare('Hide finished reminders', [rent], [status, finished, rent, done]), false);
});

test('sorting requires the requested key and direction, retaining ties and checkbox states', () => {
  assert.equal(compare('Sort by title A to Z', [book, rent, finished]).kind, 'order');
  assert.equal(compare('Sort by title A to Z', [rent, book, finished]), false);
  assert.equal(compare('Sort by title Z to A', [book, rent, finished]), false);
  assert.equal(compare('Sort by due date', [finished, book, rent]).kind, 'order');
  assert.equal(compare('Sort by due date', [book, rent, finished]), false);
  assert.equal(compare('Reverse the list', [book, rent, finished]).kind, 'order');
  assert.equal(compare('Do not reverse the list', [book, rent, finished]), false);
  assert.equal(compare('Sort by date', [finished, rent, book], [rent, book, finished]), false);
});

test('formatting may only transform the requested fields, on all matching items', () => {
  const upper = saved.map(r => ({ ...r, words: [r.words[0], r.words[1].toUpperCase()] }));
  const short = saved.map(r => ({ ...r, words: [r.words[0], r.words[1].slice(0, 3)] }));
  const brief = 'Put the day in capitals';
  assert.equal(compare(brief, upper).kind, 'format');
  assert.equal(compare(brief, short), false);
  assert.equal(compare(brief, upper.with(1, rent)), false);
  assert.equal(compare(brief, upper.with(1, { ...upper[1], controls: 'changed' })), false);
  assert.equal(compare('Uppercase titles', upper), false);
  assert.equal(compare('Shorten weekdays', short).kind, 'format');
  assert.equal(compare('Larger text plus friendlier date wording', short).kind, 'format');
});

test(
  'the private publisher binds only the correct visible rows and keeps hidden notes private',
  { timeout: 90000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const script = (list = 'data.items') => `
    const {data} = await (await fetch('/api/state')).json();
    for (const item of ${list}) {
      const row = document.createElement('li');
      row.textContent = item.title + ' ' + item.due;
      document.body.append(row);
    }
  `;
    const data = { items: saved.map(({ words: [title, due], done }) => ({ title, due, done, notes: 'kept private' })) };
    const { site, active, write, publish } = await fixture(t, script());
    await write('state', 0, data);
    const hide = 'Hide finished reminders';
    const filtered = 'data.items.filter(item => !item.done)';
    let local;
    const check = (list, brief) =>
      publish(script(list), undefined, undefined, {
        scope: ['personal', 'project', 'goal', 'tree'],
        brief,
        preview: (proposal, comparison) => {
          local = { proposal, comparison };
        }
      });
    for (const [list, brief] of [
      ['data.items.filter((item,index) => index !== 1)', hide],
      [filtered, 'Do not hide anything'],
      ['data.items.slice(1).concat(data.items[0])', 'Sort by title A to Z']
    ]) {
      await assert.rejects(check(list, brief), error => error.status === 409 && !error.displayReview);
      assert.equal(local, undefined);
    }
    await assert.rejects(check(filtered, hide), error => {
      assert.equal(error.displayReview.kind, 'filter');
      assert.equal(error.displayReview.proposal, local.proposal);
      assert.doesNotMatch(JSON.stringify(error), /Pay rent|Take pills|kept private/);
      return true;
    });
    assert.deepEqual(local.comparison.removed, [{ words: finished.words, checks: [] }]);
    assert.doesNotMatch(JSON.stringify(local), /kept private|canonicalWords/);
    assert.equal(site.current().hash, active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data });
  }
);

test(
  'a local comparison is required for approval and stays out of project history and ordinary state',
  { timeout: 60000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-private-display-');
    const app = createApp({
      dataDir: join(dir, 'personal'),
      goalRoot: join(dir, 'builds'),
      connectionOptions: { env: {} },
      checkCodex: async () => ({ available: true }),
      getModels: async () => []
    });
    cleanup.defer(() => app.close());
    // Exercise the real protected API and browser with a pending synthetic
    // question. No worker, deployment or AI provider is needed for this test.
    app.store.put('local_settings', { id: 'queue', paused: true });
    const previews = displayPreviews(app.store);
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const root = 'http://127.0.0.1:' + app.server.address().port;
    const state = async () => (await fetch(root + '/api/state')).json();
    const csrf = (await state()).csrf;
    async function post(url, body, expected = 200) {
      const response = await fetch(root + '/api/' + url, {
        method: 'POST',
        headers: { 'X-Peyton-Token': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: 'personal', ...body })
      });
      assert.equal(response.status, expected);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json();
    }
    const provider = 'codex';
    await post('review/settings', { provider, enabled: true, deepseekMaxUsdPerTicket: 0, chatMaxUsdPerProjectDay: 0 });
    const project = await post('private-apps', {
      provider,
      approve: true,
      requestId: crypto.randomUUID(),
      name: 'Reminders',
      brief: 'Hide finished reminders'
    });
    const path = 'projects/' + project.id + '/objectives';
    const original = app.store
      .where('local_settings', 'projectId', project.id)
      .find(x => x.id.startsWith('project-objective:'));
    const current = () => app.store.get('local_settings', original.id);
    const review = proposal => {
      let comparison;
      const summary = compare(original.brief, [rent, book], saved, data => (comparison = data));
      const at = new Date().toISOString();
      const row = app.store.put('local_settings', {
        ...original,
        status: 'awaiting_display',
        updatedAt: at,
        examplesApprovedAt: at,
        ticketIds: ['synthetic'],
        displayReview: { ...summary, proposal, askedAt: at }
      });
      previews.remember(row.id, proposal, comparison);
      return { proposal, updatedAt: row.updatedAt };
    };
    const id = original.id;
    const binding = review('first');
    const preview = { ...binding, previewDisplay: id };
    const approve = { ...binding, approveDisplay: id, approve: true };
    await post(path, { ...preview, workspace: 'work' }, 403);
    await post(path, { ...preview, proposal: 'changed' }, 409);
    await post(path, approve, 409);
    await post(path, { cancel: id, ...binding, proposal: 'changed' }, 409);
    const expired = await post(path, preview);
    previews.discard(id);
    await post(path, { ...approve, receipt: expired.receipt }, 409);
    assert.deepEqual(await post(path, preview), { rechecking: true });
    assert.ok(current().displayDecisions[0].expiredAt);
    assert.ok(!current().displayDecisions[0].approvedAt);
    review('second');
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({
      ...(process.platform === 'linux' ? { executablePath: '/usr/bin/chromium' } : { channel: 'chrome' }),
      chromiumSandbox: true,
      headless: true
    });
    cleanup.defer(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(7500);
    await page.addInitScript(() => globalThis.localStorage.setItem('peyton-space', 'personal'));
    await page.goto(root);
    const compareButton = page.getByRole('button', { name: 'Compare saved items' });
    const dialog = page.getByRole('dialog');
    await compareButton.click();
    await dialog.getByText('Hidden in the update').waitFor();
    assert.match(await dialog.innerText(), /Take pills.*Monday/);
    assert.match(await dialog.innerText(), /Pay rent.*Friday/);
    await page.keyboard.press('Escape');
    await page.locator('#modal .dialog-body').waitFor({ state: 'detached' });
    assert.equal(await page.getByText(/Take pills/).count(), 0);
    const decision = async label => {
      await compareButton.click();
      await dialog.getByRole('button', { name: label }).click();
      await dialog.waitFor({ state: 'hidden' });
      const data = await state();
      const history = JSON.stringify(projectHistory(data, 'personal', project.id));
      assert.doesNotMatch(JSON.stringify(data) + history, /Pay rent|Book dentist|Take pills|receipt":"/);
      assert.equal(previews.open(current()), null);
      return history;
    };
    const declined = await decision('Keep the current version');
    assert.equal(current().status, 'withdrawn');
    assert.ok(current().displayDecisions[0].declinedAt);
    assert.match(declined, /Customer declined the display change/);
    assert.doesNotMatch(declined, /Customer approved the display change/);
    review('third');
    await page.reload();
    const approved = await decision('Approve this display change');
    assert.equal(current().status, 'building');
    assert.ok(current().displayDecisions[0].approvedAt);
    assert.match(approved, /Customer approved the display change/);
  }
);

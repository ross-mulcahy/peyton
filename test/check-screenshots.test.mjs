import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkScreenshotGroups,
  checkScreenshotLabel,
  checkBuild,
  checkScreenshotsMarkup,
  CHECK_SCREENSHOT_IMAGES
} from '../public/check-screenshots.js';

const image = (path, id = path) => ({ id, path, filename: path.split('/').pop(), media: 'image', mime: 'image/png' });
const report = (passed = true) => ({
  passed,
  checks: [
    { kind: 'command', passed: true },
    { kind: 'native-smoke', passed, nativeBuild: '45', nativeVersion: '1.2' },
    {
      kind: 'browser-ui',
      passed,
      viewports: [
        { name: 'desktop', passed: true },
        { name: 'mobile', passed }
      ]
    }
  ]
});
const run = (id, at, artifacts, extra = {}) => ({
  id,
  ticketId: 't1',
  revision: 1,
  type: 'verification',
  provider: 'local',
  context: { project: { testProfile: { ticketIds: ['t1'] } }, ticket: { id: 't1', revision: 1 } },
  phaseName: 'Build',
  startedAt: at,
  endedAt: at,
  report: report(),
  artifacts,
  ...extra
});
const date = value => `on ${value}`;

test('check screenshots get plain names, pass state and the build they ran on', () => {
  const r = report(false);
  assert.deepEqual(checkScreenshotLabel(image('verification/native.png'), r), {
    label: 'App smoke test · final screen',
    passed: false
  });
  assert.equal(
    checkScreenshotLabel(image('verification/native-inbox_list.png'), r).label,
    'App smoke test · inbox list'
  );
  assert.deepEqual(checkScreenshotLabel(image('verification/browser-desktop-2.png'), r), {
    label: 'Browser check · desktop · screenshot 2',
    passed: true
  });
  assert.equal(checkScreenshotLabel(image('verification/browser-mobile-1.png'), r).passed, false);
  assert.equal(checkBuild(r), 'Version 1.2 (build 45)');
  assert.equal(checkBuild({ checks: [] }), '');
});

test('only check screenshots from this ticket are shown, newest run first and bounded', () => {
  const many = Array.from({ length: 20 }, (_, i) => image(`verification/browser-desktop-${i + 1}.png`, `b${i}`));
  const runs = [
    run('old', '2026-12-01T10:00:00Z', [image('verification/native.png', 'n-old')]),
    run('new', '2026-12-03T10:00:00Z', many),
    run('mid', '2026-12-02T10:00:00Z', [image('verification/native.png', 'n-mid')]),
    run('oldest', '2026-11-01T10:00:00Z', [image('verification/native.png', 'n-oldest')]),
    run('worker', '2026-12-04T10:00:00Z', [image('docs/icon.png')], { report: undefined }),
    run('text', '2026-12-04T10:00:00Z', [{ id: 'x', path: 'verification/report.json', media: 'text' }]),
    run('other', '2026-12-05T10:00:00Z', [image('verification/native.png')], { ticketId: 't2' }),
    run('deleted', '2026-12-05T10:00:00Z', [image('verification/native.png')], { deletedAt: 'x' })
  ];
  const { groups, older } = checkScreenshotGroups({ id: 't1', revision: 1 }, runs);
  assert.deepEqual(
    groups.map(g => g.run.id),
    ['new']
  );
  assert.equal(groups[0].images.length, CHECK_SCREENSHOT_IMAGES);
  assert.equal(older, 3);
  const few = checkScreenshotGroups(
    { id: 't1', revision: 1 },
    runs.filter(r => r.id !== 'new')
  );
  assert.deepEqual(
    few.groups.map(g => g.run.id),
    ['mid', 'old', 'oldest']
  );
  assert.equal(few.older, 0);
});

test('the ticket section links each screenshot inline and escapes names', () => {
  const markup = checkScreenshotsMarkup(
    { id: 't1', revision: 1 },
    [run('r1', '2026-12-03T10:00:00Z', [image('verification/native-<b>.png', 'a1')], { phaseName: 'Verify <x>' })],
    { date }
  );
  assert.match(markup, /What Peyton saw/);
  assert.match(markup, /src="\/api\/runs\/r1\/artifacts\/a1\/image"/);
  assert.match(markup, /After Verify &lt;x&gt; · Version 1\.2 \(build 45\) · on 2026-12-03T10:00:00Z/);
  assert.match(markup, /App smoke test · &lt;b&gt;/);
  assert.ok(!markup.includes('<b>'));
  assert.equal(checkScreenshotsMarkup({ id: 't1', revision: 1 }, [], { date }), '');
});

test('shared smoke images stay collapsed rather than suggesting ticket acceptance evidence', () => {
  // Synthetic replay of a Keychain ticket whose shared suite captured a time-zone fixture.
  const ticket = { id: 't1', revision: 2 };
  const shared = run('shared', '2026-12-03', [image('verification/native-timezone-utc.png', 'tz')], {
    revision: 2,
    context: { project: { testProfile: {} }, ticket }
  });
  const { groups } = checkScreenshotGroups(ticket, [shared]);
  assert.equal(groups[0].scope, 'general');
  const markup = checkScreenshotsMarkup(ticket, [shared], { date });
  const disclosure = markup.indexOf('<details>');
  assert.ok(disclosure > 0);
  assert.match(markup.slice(0, disclosure), /No ticket-specific screenshots/);
  assert.doesNotMatch(markup.slice(0, disclosure), /<img|Checks passed|timezone/);
  assert.doesNotMatch(markup, /<details[^>]*\bopen\b/);
  assert.match(markup, /General app check screenshots \(1\)/);
  assert.match(
    markup,
    /not tied to this ticket&#39;s acceptance criteria|not tied to this ticket's acceptance criteria/
  );
  assert.match(markup.slice(disclosure), /General checks passed/);
  assert.match(markup.slice(disclosure), /artifacts\/tz\/image/);
});

test('only exact single-ticket scope saved on the current revision is promoted', () => {
  const ticket = { id: 't1', revision: 2 };
  const snapshot = (ticketIds, savedTicket = ticket) => ({
    project: { testProfile: { ticketIds } },
    ticket: savedTicket
  });
  const shots = [image('verification/native.png')];
  const runs = [
    run('current', '2026-12-01', shots, { revision: 2, context: snapshot(['t1']) }),
    run('shared', '2026-12-02', shots, { revision: 2, context: snapshot(['t1', 't2']) }),
    run('other-scope', '2026-12-03', shots, { revision: 2, context: snapshot(['t2']) }),
    run('old', '2026-12-04', shots),
    run('unknown-revision', '2026-12-05', shots, { revision: undefined }),
    run('wrong-snapshot', '2026-12-06', shots, { revision: 2, context: snapshot(['t1'], { id: 't2', revision: 2 }) }),
    run('old-snapshot', '2026-12-07', shots, { revision: 2, context: snapshot(['t1'], { id: 't1', revision: 1 }) }),
    run('legacy', '2026-12-08', shots, { revision: 2, context: undefined }),
    run('worker', '2026-12-09', shots, { type: 'execute', revision: 2, context: snapshot(['t1']) })
  ];
  const { groups, older } = checkScreenshotGroups(ticket, runs);
  assert.equal(groups[0].run.id, 'current', 'scoped evidence is not crowded out by general screenshots');
  assert.deepEqual(
    groups.filter(g => g.scope === 'ticket').map(g => g.run.id),
    ['current']
  );
  assert.deepEqual(
    groups.filter(g => g.scope === 'general').map(g => g.run.id),
    ['legacy', 'old-snapshot']
  );
  assert.equal(older, 5);
  assert.ok(groups.every(g => g.run.revision === 2));
  // A later project configuration cannot retroactively make a shared run ticket-specific.
  const shared = runs.find(r => r.id === 'shared');
  assert.equal(checkScreenshotGroups(ticket, [shared]).groups[0].scope, 'general');
});

test('previous revisions remain in run history without an inline gallery', () => {
  const markup = checkScreenshotsMarkup(
    { id: 't1', revision: 2 },
    [run('old', '2026-12-01', [image('verification/native.png')])],
    { date }
  );
  assert.match(markup, /No ticket-specific screenshots/);
  assert.match(markup, /previous revisions/);
  assert.doesNotMatch(markup, /<img|<details>/);
  const unknown = checkScreenshotsMarkup(
    { id: 't1' },
    [run('unknown', '2026-12-01', [image('verification/native.png')], { revision: undefined })],
    { date }
  );
  assert.doesNotMatch(unknown, /<img|<details>/);
});

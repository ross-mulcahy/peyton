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
  const { groups, older } = checkScreenshotGroups('t1', runs);
  assert.deepEqual(
    groups.map(g => g.run.id),
    ['new']
  );
  assert.equal(groups[0].images.length, CHECK_SCREENSHOT_IMAGES);
  assert.equal(older, 3);
  const few = checkScreenshotGroups(
    't1',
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
    { id: 't1' },
    [run('r1', '2026-12-03T10:00:00Z', [image('verification/native-<b>.png', 'a1')], { phaseName: 'Verify <x>' })],
    { date }
  );
  assert.match(markup, /What Peyton saw/);
  assert.match(markup, /src="\/api\/runs\/r1\/artifacts\/a1\/image"/);
  assert.match(markup, /After Verify &lt;x&gt; · Version 1\.2 \(build 45\) · on 2026-12-03T10:00:00Z/);
  assert.match(markup, /App smoke test · &lt;b&gt;/);
  assert.ok(!markup.includes('<b>'));
  assert.equal(checkScreenshotsMarkup({ id: 't1' }, [], { date }), '');
});

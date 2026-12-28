import test from 'node:test';
import assert from 'node:assert/strict';
import { realpath, mkdtemp, cp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfile, runVerification, previewTestProfile, browserSetup, browserCheck } from '../lib/verification.mjs';
import { interestProfile } from './fixtures/browser-interest/profile.mjs';
const fixtureURL = new URL('./fixtures/browser-interest/', import.meta.url);
async function fixture(t, cleanup = true) {
  const root = await mkdtemp(join(tmpdir(), 'peyton-browser-'));
  await cp(fixtureURL, root, { recursive: true });
  if (cleanup)
    t.after(() =>
      rm(root, { recursive: true, force: true }).then(() => rm(root + '-data', { recursive: true, force: true }))
    );
  return root;
}
// Tests that launch real Chrome skip with a reason when Chrome is not installed (e.g. Linux CI).
// Set PEYTON_REQUIRE_CHROME=1 to make them run, and fail, anyway.
const chrome = process.env.PEYTON_REQUIRE_CHROME === '1' ? { available: true } : await browserSetup();
const needsChrome = {
  skip: chrome.available
    ? false
    : 'Google Chrome is not installed, so real-browser checks are skipped. Set PEYTON_REQUIRE_CHROME=1 to run them anyway.'
};
const run = (root, profile = interestProfile()) =>
  runVerification({
    project: { path: root, testProfile: profile },
    outputDirectory: join(root, 'artifacts'),
    signal: new AbortController().signal,
    onEvent: () => {}
  });
test('browser profiles reject ambiguous locators, external targets, unbounded mocks and missing fingerprints', () => {
  const p = interestProfile();
  assert.equal(testProfile(p).browser.viewports.length, 2);
  for (const browser of [
    { ...p.browser, url: 'https://example.test', webRoot: undefined },
    { ...p.browser, steps: [{ action: 'press', selector: 'body', value: 'Control+R' }] },
    { ...p.browser, steps: [{ action: 'fill', selector: '#a', label: 'Email', value: 'x' }] },
    { ...p.browser, mocks: [{ path: '//remote.test', method: 'POST', responses: [{ status: 201 }] }] },
    { ...p.browser, viewports: [{ name: 'bad/name', width: 1, height: 1 }] }
  ])
    assert.throws(() => testProfile({ ...p, browser }));
  assert.throws(() => testProfile({ ...p, sources: [] }));
});
test('generated test plans are previewed without running commands and reject symlinks', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'peyton.test-profile.json'), JSON.stringify(interestProfile()));
  const preview = await previewTestProfile({ path: root });
  assert.equal(preview.profile.browser.viewports.length, 2);
  assert.ok(preview.manifestSha256);
  await rm(join(root, 'peyton.test-profile.json'));
  await symlink('/etc/hosts', join(root, 'peyton.test-profile.json'));
  await assert.rejects(previewTestProfile({ path: root }));
});
test(
  'real Chrome tests keyboard, form success/validation/duplicate/failure on desktop and mobile with retained evidence',
  needsChrome,
  async t => {
    const root = await fixture(t),
      result = await run(root);
    assert.equal(result.report.passed, true, JSON.stringify(result.report));
    const browser = result.report.checks.find(c => c.kind === 'browser-ui');
    assert.equal(browser.viewports.length, 2);
    assert.equal(browser.checks.length, 44);
    assert.ok(browser.checks.every(c => c.passed));
    assert.ok(browser.viewports.every(v => v.mockedResponses === 3 && v.unexpectedRequests === 0));
    for (const name of [
      'browser-desktop-trace.zip',
      'browser-mobile-trace.zip',
      'browser-desktop-console.json',
      'browser-mobile-network.json',
      'browser-report.json'
    ])
      assert.ok(
        result.artifacts.some(a => a.filename === name),
        name
      );
    assert.ok(result.report.source.sha256);
    assert.ok(result.artifacts.filter(a => a.mime === 'image/png').length >= 4);
    const diagnostics = result.artifacts.find(a => a.filename === 'browser-mobile-network.json'),
      rows = JSON.parse(await readFile(join(root, 'artifacts', 'artifacts', diagnostics.id + '.bin'), 'utf8'));
    assert.ok(rows.some(r => r.status === 503 && r.expected));
  }
);
test(
  'real Chrome failures retain screenshot/trace and fail for console errors, missing assertions and external requests',
  needsChrome,
  async t => {
    const root = await fixture(t);
    await writeFile(
      join(root, 'app.js'),
      'console.error("Synthetic unexpected console error"); fetch("https://example.invalid/blocked").catch(()=>{});'
    );
    const profile = interestProfile();
    profile.browser.viewports = [profile.browser.viewports[0]];
    profile.browser.mocks = [];
    profile.browser.steps = [
      { action: 'visible', role: 'heading', accessibleName: 'Interest registration · synthetic preview' }
    ];
    const result = await run(root, profile);
    assert.equal(result.report.passed, false);
    assert.ok(result.artifacts.some(a => a.filename === 'browser-desktop-trace.zip'));
    assert.ok(result.artifacts.some(a => a.filename.endsWith('.png')));
    const report = result.report.checks[0];
    assert.ok(report.viewports[0].consoleErrors > 0 || report.viewports[0].unexpectedRequests > 0);
    profile.browser.steps = [{ action: 'visible', selector: '#nonexistent', name: 'Required control missing' }];
    const missing = await run(root, profile);
    assert.equal(missing.report.passed, false);
    assert.match(missing.report.checks[0].error, /Required control missing/);
  }
);
test('bounded browser diagnostics cannot hide a late error', needsChrome, async t => {
  const root = await fixture(t);
  await writeFile(
    join(root, 'app.js'),
    'for(let i=0;i<110;i++)console.log("Synthetic log",i);console.error("Late synthetic failure");'
  );
  const profile = interestProfile();
  profile.browser.viewports = [profile.browser.viewports[0]];
  profile.browser.mocks = [];
  profile.browser.steps = [
    { action: 'visible', role: 'heading', accessibleName: 'Interest registration · synthetic preview' }
  ];
  const result = await run(root, profile);
  assert.equal(result.report.passed, false);
  assert.equal(result.report.checks[0].viewports[0].diagnosticsTruncated, true);
});
test(
  'browser checks continue through the queue and preserve source identity while failures stay pending',
  needsChrome,
  async t => {
    const { createApp } = await import('../server.mjs');
    const root = await fixture(t, false),
      profile = interestProfile();
    let calls = 0;
    const app = createApp({
      dataDir: root + '-data',
      connectionOptions: { env: {} },
      checkCodex: async () => ({ available: true }),
      workers: {
        codex: async () => {
          calls++;
          return {
            outcome: 'completed',
            summary: 'Synthetic phase completed after inspecting the exact-source browser evidence.',
            deliverables: ['Synthetic result'],
            questions: []
          };
        }
      }
    });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await app.close();
      await rm(root, { recursive: true, force: true }).then(() => rm(root + '-data', { recursive: true, force: true }));
    });
    const base = `http://127.0.0.1:${app.server.address().port}`,
      token = (await (await fetch(base + '/api/state')).json()).csrf;
    const post = async (path, body) => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
        body: JSON.stringify(body)
      });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      return result;
    };
    await writeFile(join(root, 'peyton.test-profile.json'), JSON.stringify(profile));
    const project = await post('/api/projects', {
        name: 'Browser queue fixture',
        workspace: 'personal',
        path: root,
        folderAccess: 'read-write',
        testProfile: profile
      }),
      ticket = await post('/api/tickets', {
        projectId: project.id,
        title: 'Synthetic browser flow',
        requirements: 'Validate the fixture.',
        acceptance: 'All configured browser assertions pass.',
        phases: ['Build', 'Verify'],
        provider: 'codex'
      }),
      queue = await post('/api/queue', { ticketId: ticket.id, mode: 'continue' });
    for (let i = 0; i < 1000 && app.store.get('queue', queue.id).status !== 'completed'; i++)
      await new Promise(r => setTimeout(r, 20));
    assert.equal(
      (await post(`/api/projects/${project.id}/test-profile/preview`, {})).profile.browser.viewports.length,
      2
    );
    assert.equal(app.store.get('queue', queue.id).status, 'completed');
    assert.deepEqual(
      app.store.all('runs').map(r => r.type),
      ['execute', 'verification', 'execute']
    );
    assert.equal(calls, 2);
    assert.equal(app.store.get('tickets', ticket.id).status, 'review');
    assert.equal(app.store.all('runs').find(r => r.type === 'verification').report.coverage, 'browser-ui');
  }
);
test('project browser controls use a read-only setup request and preview generated checks without saving them', async () => {
  const { createPlanningUI } = await import('../public/planning.js');
  const field = { value: '' },
    calls = [],
    messages = [];
  const ui = createPlanningUI({
    state: { data: {} },
    $: selector => {
      assert.equal(selector, '#project-test-profile');
      return field;
    },
    escape: value => String(value ?? ''),
    api: async (path, body, method) => {
      calls.push({ path, body, method });
      return path.includes('browser-setup')
        ? { available: true, message: 'Chrome ready' }
        : { profile: interestProfile() };
    },
    notify: message => messages.push(message)
  });
  assert.equal(await ui.handleAction('browser-setup'), true);
  assert.equal(calls[0].method, 'GET');
  assert.equal(await ui.handleAction('load-test-plan', 'synthetic-project'), true);
  assert.ok(field.value.includes('autoVerify'));
  assert.equal(calls.length, 2);
  assert.ok(messages.at(-1).includes('Save project context'));
  assert.ok(ui.contextFields({ id: 'synthetic-project' }).includes('Load generated test plan'));
});
test('synthetic browser plans can be scoped to their QA ticket instead of verifying unrelated production work', async () => {
  const { verificationPhase } = await import('../lib/verification.mjs'),
    id = '11111111-1111-4111-8111-111111111111',
    profile = testProfile({ ...interestProfile(), ticketIds: [id] });
  const project = { testProfile: profile },
    phase = { name: 'Verify' };
  assert.equal(verificationPhase(project, phase, { id }), true);
  assert.equal(verificationPhase(project, phase, { id: 'other' }), false);
  assert.equal(verificationPhase(project, phase), false);
  assert.throws(() => testProfile({ ...interestProfile(), ticketIds: ['bad'] }));
});
test('browser screenshots are saved before traces so large traces cannot crowd them out', async t => {
  const root = await fixture(t);
  const result = await runVerification({
    project: { path: root, testProfile: interestProfile() },
    outputDirectory: join(root + '-data', 'artifacts'),
    signal: new AbortController().signal,
    onEvent: () => {},
    browserImpl: async (_config, { output }) => {
      await writeFile(join(output, 'browser-desktop-trace.zip'), Buffer.alloc(3_900_000));
      await writeFile(join(output, 'browser-mobile-trace.zip'), Buffer.alloc(2_300_000));
      await writeFile(join(output, 'browser-desktop-1.png'), Buffer.alloc(300_000, 1));
      return {
        passed: true,
        checks: [],
        viewports: [],
        evidenceFiles: ['browser-desktop-trace.zip', 'browser-mobile-trace.zip', 'browser-desktop-1.png']
      };
    }
  });
  const names = result.artifacts.map(a => a.filename);
  assert.ok(names.includes('browser-desktop-1.png'), names.join(', '));
  assert.ok(names.includes('browser-desktop-trace.zip'));
  assert.ok(!names.includes('browser-mobile-trace.zip'));
  assert.ok(result.artifactWarnings.some(w => w.includes('browser-mobile-trace.zip')));
});

test(
  'DL-03: Chrome preview serves frozen interactive files offline and rejects a stale launch',
  needsChrome,
  async t => {
    const { createPreview } = await import('../lib/preview.mjs');
    const { chromium } = await import('playwright-core');
    const path = await fixture(t);
    const profile = testProfile(interestProfile());
    const project = { id: 'p', path, testProfile: profile };
    const ticket = { id: 't', projectId: 'p', revision: 1, status: 'review', updatedAt: 'one' };
    const { report } = await run(path, profile);
    const check = {
      id: 'r',
      status: 'succeeded',
      ticketId: 't',
      revision: 1,
      provider: 'local',
      type: 'verification',
      context: { project },
      report
    };
    let browser;
    const preview = createPreview(
      {
        store: { get: table => (table === 'tickets' ? ticket : project), where: () => [check] },
        projectPath: async x => x,
        hasActive: () => false
      },
      async () => (browser = await chromium.launch({ channel: 'chrome', headless: true }))
    );
    t.after(() => preview.close());
    const body = { runId: 'r', expectedUpdatedAt: 'one' };
    await preview.open('t', body);
    const page = browser.contexts()[0].pages()[0];
    await page.getByLabel('Email address *').fill('bad');
    await page.getByRole('button').click();
    assert.match(await page.getByRole('alert').innerText(), /valid email/);
    assert.equal(await page.evaluate(async () => (await fetch('/unlisted.txt')).status), 404);
    assert.equal(
      await page.evaluate(async () =>
        fetch('https://outside.invalid/').then(
          () => true,
          () => false
        )
      ),
      false
    );
    await writeFile(join(path, 'index.html'), 'stale');
    await assert.rejects(preview.open('t', body), /current passing/);
  }
);

test('goal evidence measures empty search hints at 320px and restores the original journey', needsChrome, async t => {
  const root = await realpath(await fixture(t));
  await writeFile(
    join(root, 'index.html'),
    `<!doctype html>
    <style>input{font:16px monospace;width:260px;padding:4px} @media(max-width:340px){input{width:160px}}</style>
    <input type="search" data-testid="query" placeholder="Synthetic long hint">
    <input type="search" placeholder="Never record">
    <button onclick="this.textContent=innerWidth" data-testid="width">Test</button>`
  );
  const result = await browserCheck(
    {
      webRoot: '.',
      viewports: [{ name: 'mobile', width: 390, height: 844 }],
      steps: [
        { action: 'visible', testId: 'query' },
        { action: 'click', testId: 'width' },
        { action: 'text', testId: 'width', value: '390' }
      ]
    },
    { root, output: root, signal: new AbortController().signal, onEvent() {}, measureLayout: true }
  );
  assert.equal(result.passed, true, JSON.stringify(result.errors));
  const layout = result.viewports[0].layout;
  assert.equal(layout.length, 3);
  assert.equal(layout[1].narrow, true);
  assert.equal(layout[1].overflow, 0);
  assert.ok(layout[0].search[0].textWidth < layout[0].search[0].available);
  assert.ok(layout[1].search[0].textWidth > layout[1].search[0].available);
  assert.ok(layout[1].search[1].textWidth < layout[1].search[1].available);
  assert.doesNotMatch(JSON.stringify(layout), /Synthetic|Never/);
});

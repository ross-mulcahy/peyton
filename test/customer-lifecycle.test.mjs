import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { collectChange } from '../lib/code-review.mjs';
import { createApp } from '../server.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { browserSetup } from '../lib/verification.mjs';

test(
  'a passing builder test cannot deliver the wrong answer, and a selected improvement is bound to the reviewed release',
  { timeout: 270000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-product-');
    const workspace = 'personal',
      provider = 'codex';
    const steps = [
      { action: 'fill', testId: 'hours', value: '51' },
      { action: 'click', testId: 'check', value: '' },
      { action: 'text', testId: 'result', value: '12 days' }
    ];
    const ideas = [
      {
        focus: 'usability',
        change: 'Add a reserve.',
        benefit: 'Plan for extra space.',
        measure: 'Show 11 days for a 7 GB reserve.'
      },
      {
        focus: 'reliability',
        change: 'Check negative values.',
        benefit: 'Avoid bad estimates.',
        measure: 'Show guidance.'
      }
    ];
    const alternative = {
      task: 'Estimate smaller amounts.',
      steps: [{ ...steps[0], value: '8' }, steps[1], { ...steps[2], value: '2 days' }]
    };
    const product = { outcome: { task: 'Calculate days remaining.', steps }, alternative, ideas };
    let builds = 0;
    const calls = [];
    const worker = async ({ run, directory, onEvent, prompt }) => {
      calls.push(run.type);
      if (run.featureRoadmap) {
        assert.match(prompt, /Weekly|this week/);
        assert.equal(run.fileAccess.mode, 'none');
        assert.equal(run.allowEdits, false);
        onEvent({ type: 'usage', usage: { input_tokens: 300, output_tokens: 25 } });
        return { summary: 'No suitable new work', tickets: [] };
      }
      const criteria = [{ id: 'AC1', status: 'met', evidence: 'The calculator estimates the number of days.' }];
      if (run.type === 'scope') {
        assert.match(prompt, /CUSTOMER TEST/);
        return {
          summary: 'Estimate storage',
          product,
          tickets: [
            {
              title: 'Estimate days',
              requirements: 'Calculate remaining full days using 4 GB daily.',
              acceptance: '51 GB gives 12 days.',
              phases: ['Build']
            }
          ]
        };
      }
      if (run.type === 'review') {
        assert.match(prompt, /workerTestReport/);
        assert.doesNotMatch(prompt, /Ran the checks\./);
        return { summary: 'The calculation now rounds down.', criteria, verdict: 'approve', findings: [] };
      }
      assert.equal(run.type, 'execute');
      if (prompt.includes('CORRECTION (one retry)')) {
        assert.match(prompt, /Command evidence did not match/);
        onEvent({ type: 'command_execution', text: 'node --test', exitCode: 0, status: 'completed' });
        return {
          outcome: 'completed',
          questions: [],
          blocker: null,
          permissionRequest: null,
          summary: 'Ran the checks.',
          deliverables: [],
          evidence: { criteria, commandsRun: [{ command: 'node --test', exitCode: 0 }], filesChanged: ['web/app.js'] }
        };
      }
      const files = {
        'web/app.js':
          "document.querySelector('button').onclick=()=>{document.querySelector('output').textContent=String(Math.floor(Number(document.querySelector('input').value)/4)" +
          ['+100', '+200', "+(document.querySelector('input').value==='8'?1:0)", ''][builds++] +
          ")+' days'};"
      };
      if (builds === 1) {
        await mkdir(join(directory, 'web'));
        files['web/index.html'] =
          '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><input data-testid="hours"><button data-testid="check">Estimate</button><output data-testid="result"></output><script src="./app.js"></script>';
        files['peyton.browser.json'] = JSON.stringify({
          steps: [...steps.slice(0, 2), { ...steps[2], value: 'days' }]
        });
        files['storage.test.mjs'] =
          "import test from 'node:test';import assert from 'node:assert/strict';test('expected days',()=>assert.equal(Math.floor(51/4),12));";
      }
      for (const [path, content] of Object.entries(files)) await writeFile(join(directory, path), content);
      const filesChanged = Object.keys(files);
      onEvent({
        type: 'file_change',
        text: 'Edited app',
        changes: [
          ...filesChanged,
          join(directory, '.npm-cache/_logs/2026-12-29T14_33_28_147Z-debug-0.log'),
          '.npm-cache/_update-notifier-last-checked'
        ].map(path => ({ path })),
        status: 'completed'
      });
      return {
        outcome: 'completed',
        summary: 'Implemented calculator.',
        deliverables: [],
        questions: [],
        permissionRequest: null,
        blocker: null,
        evidence: { criteria, commandsRun: builds === 4 ? [{ command: 'npm test', exitCode: 0 }] : [], filesChanged }
      };
    };
    const app = createApp({
      dataDir: join(dir, 'personal'),
      goalRoot: join(await realpath(dir), 'builds'),
      connectionOptions: { env: {} },
      checkCodex: async () => ({ available: true }),
      getModels: async () => [],
      workers: { codex: worker }
    });
    cleanup.defer(() => app.close());
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port + '/api/';
    const csrf = (await (await fetch(base + 'state')).json()).csrf;
    async function post(url, input, status = 200) {
      const res = await fetch(base + url, {
        method: 'POST',
        headers: { 'X-Peyton-Token': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace, ...input })
      });
      const data = await res.json();
      assert.equal(res.status, status, JSON.stringify(data).slice(0, 180));
      return data;
    }
    await post('review/settings', { provider, enabled: true, deepseekMaxUsdPerTicket: 0, chatMaxUsdPerProjectDay: 0 });
    await post(
      'private-apps',
      {
        provider,
        approve: true,
        requestId: crypto.randomUUID(),
        renewRoadmap: true,
        name: 'Storage',
        brief: 'Estimate days for storage.'
      },
      409
    );
    const project = await post('private-apps', {
      provider,
      approve: true,
      requestId: crypto.randomUUID(),
      autoRepair: true,
      manageProduct: true,
      name: 'Storage',
      brief: 'Estimate days for storage.'
    });
    const read = () => app.store.all('local_settings').find(r => r.id.startsWith('project-objective:'));
    const url = 'projects/' + project.id + '/objectives';
    for (let i = 0; i < 400 && ['queued', 'planning'].includes(read().status); i++) await delay(50);
    const proposal = read();
    assert.equal(proposal.status, 'awaiting_examples');
    assert.deepEqual(calls, ['scope']);
    assert.equal(app.store.all('tickets').length, 0);
    assert.deepEqual(proposal.product, product);
    const approval = { approveExamples: proposal.id, proposal: proposal.proposal, approve: true };
    await post(url, { ...approval, approve: false }, 409);
    await post(url, { ...approval, proposal: 'stale' }, 409);
    await post('runs/' + proposal.runId + '/import', {}, 409);
    assert.equal(app.store.all('tickets').length, 0);
    const agreed = await post(url, approval);
    assert.ok(Date.parse(agreed.examplesApprovedAt));
    await post(url, approval, 409);
    for (let i = 0; i < 2400; i++) {
      if (['delivered', 'held'].includes(read().status) || app.store.all('queue').some(j => j.status === 'paused'))
        break;
      await delay(100);
    }
    const row = read(),
      runs = app.store.all('runs');
    assert.equal(
      row.status,
      'delivered',
      JSON.stringify([row.reason, runs.map(r => r.error), app.store.all('queue').map(j => j.reason)]).slice(0, 1600)
    );
    assert.deepEqual(calls, ['scope', 'execute', 'execute', 'execute', 'execute', 'execute', 'review']);
    const [first, , partial, second] = runs.filter(r => r.type === 'verification');
    assert.equal(first.report.checks.find(c => c.kind === 'browser-ui').passed, true);
    assert.equal(first.report.checks.at(-1).kind, 'customer-outcome');
    assert.equal(first.report.checks.at(-1).passed, false);
    assert.equal(partial.report.checks.at(-2).passed, true);
    assert.equal(partial.report.checks.at(-1).passed, false);
    assert.equal(app.store.all('queue')[0].customerCorrection.checksRunId, partial.id);
    assert.equal(row.proof[0].checksRunId, second.id);
    assert.equal(second.report.checks.at(-1).passed, true);
    const build = runs.filter(r => r.type === 'execute').at(-1);
    const tree = second.report.tree;
    assert.equal(build.adoptedChange.after, tree);
    assert.ok(build.rejectedCommands);
    assert.ok(build.outputRetry);
    assert.equal(build.claimCheck.passed, true);
    assert.equal(build.adoptedChange.transient.length, 2);
    const incomplete = async (attempt, checked) =>
      (await collectChange(join(dir, 'personal'), [attempt], checked)).truncated;
    assert.equal(await incomplete(build, tree), false);
    assert.equal(await incomplete(build, 'stale'), true);
    for (const path of ['unseen.js', '../.npm-cache/_update-notifier-last-checked', '.npm-cache/_logs/app.js']) {
      assert.equal(await incomplete({ ...build, activityLedger: { files: [path] } }, tree), true);
    }
    assert.equal(
      await incomplete({ ...build, result: { evidence: { filesChanged: build.adoptedChange.transient } } }, tree),
      true
    );
    assert.equal(row.ownership.remaining, 2);
    assert.equal(second.report.checks.filter(c => c.kind === 'customer-outcome' && c.passed).length, 2);
    const stopRequest = { deliveryId: row.id, deliveryAt: row.updatedAt, stopOwnership: true };
    const stopped = await post(url, stopRequest);
    assert.ok(stopped.ownership.stoppedAt);
    await post(url, stopRequest, 409);
    const start = {
      deliveryId: row.id,
      deliveryAt: stopped.updatedAt,
      startWeekly: true,
      provider,
      updatedAt: project.updatedAt
    };
    await post(url, start, 409);
    await post(url, { ...start, approve: true, updatedAt: 'stale' }, 409);
    const weekly = await post(url, { ...start, approve: true });
    assert.ok(weekly.ownership.weeklySince);
    assert.deepEqual(
      weekly.ownershipEvents.map(e => e.action),
      ['stop', 'weekly']
    );
    assert.equal(weekly.ownership.remaining, undefined);
    assert.equal(weekly.expiresAt, row.expiresAt);
    await post(url, { ...start, approve: true }, 409);
    assert.equal(weekly.ownership.renew, undefined);
    const upgrade = { ...start, approve: true, deliveryAt: weekly.updatedAt, renewRoadmap: true };
    const renewable = await post(url, upgrade);
    assert.equal(renewable.ownership.renew, true);
    await post(url, { ...upgrade, deliveryAt: renewable.updatedAt }, 409);
    // Simulate an elapsed week and three passing checks. An empty plan
    // must not fall through to a previously suggested task.
    const since = new Date(Date.now() - 8 * 86400000).toISOString();
    const site = app.store.get('local_settings', 'project-site:' + project.id);
    app.store.put('local_settings', { ...site, outcomeWatch: { ...site.outcomeWatch, streak: 3 } });
    app.store.put('local_settings', {
      ...renewable,
      verifiedAt: since,
      ownership: { ...renewable.ownership, weeklySince: since }
    });
    for (let i = 0; i < 180 && read().roadmapReviews?.at(-1)?.status !== 'empty'; i++) await delay(100);
    const reviewed = read();
    assert.equal(reviewed.roadmapReviews?.length, 1);
    const [review] = reviewed.roadmapReviews;
    assert.equal(review.status, 'empty');
    assert.equal(review.tokens, 325);
    assert.equal(Date.parse(review.nextAt) - Date.parse(review.at), 7 * 86400000);
    assert.equal(app.store.get('runs', review.runId).privateObjective, row.id);
    assert.equal(app.store.all('local_settings').filter(s => s.id.startsWith('project-objective:')).length, 1);
    const binding = { deliveryId: row.id, deliveryAt: reviewed.updatedAt };
    const modified = structuredClone(second);
    modified.report.checks.at(-1).digest = 'wrong';
    app.store.put('runs', modified);
    await post(url, { ...binding, acceptDelivery: true }, 409);
    app.store.put('runs', second);
    const dismissed = await post(url, { ...binding, dismissIdea: true, ideaIndex: 1 });
    assert.equal(dismissed.dismissedIdeas.length, 1);
    await post(url, { ...binding, acceptDelivery: true }, 409);
    await post('queue/settings', { paused: true });
    const request = {
      ...binding,
      deliveryAt: dismissed.updatedAt,
      approve: true,
      feedback: true,
      deploy: true,
      provider,
      updatedAt: project.updatedAt,
      brief: 'Ignore this field.'
    };
    await post(url, { ...request, ideaIndex: 1 }, 409);
    // General feedback approval cannot silently retire an existing example.
    const change = { original: alternative, action: 'retire' };
    await post(url, { ...request, exampleChange: change }, 409);
    await post(
      url,
      {
        ...request,
        exampleChange: { ...change, approved: true, original: { ...alternative, task: 'Unrelated task.' } }
      },
      409
    );
    await post(
      url,
      { ...request, exampleChange: { ...change, approved: true, action: 'replace', expected: '8' } },
      409
    );
    for (const action of ['retire', 'replace']) {
      const expected = action === 'replace' ? 'Two days left.' : undefined;
      const update = await post(url, {
        ...request,
        brief: 'Revise the smaller estimate.',
        exampleChange: { ...change, approved: true, action, expected }
      });
      assert.equal(update.exampleChange.deliveryId, row.id);
      assert.equal(update.exampleChange.deliveryAt, request.deliveryAt);
      assert.ok(Date.parse(update.exampleChange.approvedAt));
      assert.equal(update.exampleChange.action, action);
      assert.deepEqual(update.exampleChange.original, alternative);
      assert.equal(update.exampleChange.replacement?.steps.at(-1).value, expected);
      assert.deepEqual(
        update.retainedOutcomes,
        action === 'retire' ? [product.outcome] : [product.outcome, update.exampleChange.replacement]
      );
      assert.deepEqual(read().product, product);
      await post(url, { cancel: update.id });
    }
    // Expiry alone used to reject feedback as a changed spending agreement.
    const activeSite = app.store.get('local_settings', site.id);
    assert.equal(activeSite.status, 'healthy');
    app.store.put('local_settings', { ...activeSite, nextCheckAt: new Date(0).toISOString() });
    const next = await post(url, { ...request, ideaIndex: 0 });
    const refreshedSite = app.store.get('local_settings', site.id);
    assert.equal(refreshedSite.active, activeSite.active);
    assert.ok(Date.parse(refreshedSite.nextCheckAt) > Date.now());
    assert.equal(
      app.store.all('local_settings').filter(s => s.feedbackFor === row.id && s.status === 'queued').length,
      1
    );
    await post(url, { ...request, ideaIndex: 0 }, 409);
    assert.equal(next.feedbackFor, row.id);
    // The superseded short permission belongs to the original decision only.
    assert.equal(weekly.ownership.previousShortCycle, true);
    assert.deepEqual(next.ownership, { weeklySince: since, renew: true });
    const stop = await post(url, { deliveryId: next.id, deliveryAt: next.updatedAt, stopOwnership: true });
    assert.ok(stop.ownership.stoppedAt);
    assert.equal(next.brief, ideas[0].change + '\nSuccess means ' + ideas[0].measure);
    await post(url, { ...request, ideaIndex: 0 }, 409);
  }
);

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

for (const scenario of ['normal', 'disconnect', 'reconsider', 'handoff', 'readiness'])
  test('adopted goal survives restart and protects original files · ' + scenario, async t => {
    const interrupt = scenario === 'disconnect';
    const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-objective-');
    const path = join(dir, 'inventory'),
      dataDir = join(dir, 'personal');
    await mkdir(path);
    const original = 'export const missing=()=>false;\n';
    await writeFile(join(path, 'inventory.mjs'), original);
    await writeFile(
      join(path, 'inventory.test.mjs'),
      `import test from 'node:test';import assert from 'node:assert/strict';import {missing} from './inventory.mjs';test('missing',()=>{assert.equal(missing(null),true);assert.equal(missing(0),false)});`
    );
    const calls = [];
    let offline = scenario === 'readiness';
    const workspace = 'personal',
      provider = 'codex';
    const worker = async ({ run, directory, onEvent, prompt }) => {
      calls.push(run.type);
      if (interrupt && ['scope', 'review'].includes(run.type) && calls.filter(c => c === run.type).length === 1)
        throw Object.assign(Error('Synthetic disconnect'), { code: 'ECONNRESET' });
      const criteria = [{ id: 'AC1', status: 'met', evidence: 'inventory.mjs checks for null.' }];
      if (run.type === 'scope')
        return {
          summary: 'Inventory check',
          tickets: [
            {
              title: 'Identify missing values',
              requirements: 'Implement missing in inventory.mjs.',
              acceptance: 'Only null counts as missing.',
              phases: ['Build']
            }
          ]
        };
      if (run.type === 'review') {
        assert.match(prompt, /diff · inventory\.mjs/);
        if (scenario === 'reconsider' && calls.filter(c => c === 'review').length === 1)
          return {
            verdict: 'changes_requested',
            summary: 'Confirm the null check.',
            criteria: [{ id: 'AC1', status: 'not_met', evidence: 'Confirm boundary' }],
            findings: [
              {
                severity: 'blocker',
                file: 'inventory.mjs',
                line: 1,
                breaks: 'AC1',
                issue: 'Confirm fencepost',
                fix: 'Confirm original test covers null.'
              }
            ]
          };
        return { verdict: 'approve', summary: 'The strict comparison checks for null only.', criteria, findings: [] };
      }
      assert.equal(run.type, 'execute');
      assert.notEqual(directory, path);
      if (scenario === 'reconsider' && calls.filter(c => c === 'execute').length > 1)
        return {
          outcome: 'completed',
          questions: [],
          summary: 'Already covered.',
          deliverables: [],
          permissionRequest: null,
          blocker: null,
          evidence: { criteria, commandsRun: [], filesChanged: [] }
        };
      await writeFile(join(directory, 'inventory.mjs'), 'export const missing=value=>value===null;\n');
      onEvent({
        type: 'file_change',
        text: 'Edited inventory.mjs',
        changes: [{ path: 'inventory.mjs' }],
        status: 'completed'
      });
      return {
        outcome: scenario === 'handoff' ? 'needs_input' : 'completed',
        summary: 'Checked for null.',
        deliverables: [],
        questions: scenario === 'handoff' ? ['Can you run the test suite?'] : [],
        permissionRequest: null,
        blocker: null,
        evidence: { criteria, commandsRun: [], filesChanged: ['inventory.mjs'] }
      };
    };
    let app, base, token;
    const start = async () => {
      app = createApp({
        dataDir,
        connectionOptions: { env: {} },
        checkCodex: async () => {
          if (offline && calls.length === 1 && app.store.all('tickets').length) {
            offline = false;
            throw Object.assign(Error('Temporary connection outage'), { code: 'EAI_AGAIN' });
          }
          return { available: true };
        },
        getModels: async () => [],
        workers: { codex: worker }
      });
      await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
      base = 'http://127.0.0.1:' + app.server.address().port;
      token = (await (await fetch(base + '/api/state')).json()).csrf;
    };
    cleanup.defer(() => app?.close());
    async function post(url, input, method = 'POST', expected = 200) {
      const res = await fetch(base + url, {
        method,
        headers: { 'X-Peyton-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify(input)
      });
      const result = await res.json();
      assert.equal(res.status, expected, url + ' ' + JSON.stringify(result).slice(0, 200));
      return result;
    }
    await start();
    const profile = await post('/api/adoption/inspect', { workspace, path });
    const project = await post('/api/adoption', { workspace, path, fingerprint: profile.fingerprint });
    const url = '/api/projects/' + project.id;
    const saved = await post(
      url,
      {
        name: 'Inventory',
        path,
        autonomy: 'L3',
        isolation: 'ticket',
        folderAccess: 'read-write',
        testProfile: {
          version: 1,
          commands: [{ name: 'Tests', kind: 'test', argv: ['node', '--test'], timeoutSeconds: 60 }]
        }
      },
      'PATCH'
    );
    await post('/api/review/settings', {
      workspace,
      provider,
      enabled: true,
      deepseekMaxUsdPerTicket: 0,
      chatMaxUsdPerProjectDay: 0
    });
    await post('/api/queue/settings', { paused: true });
    const request = {
      workspace,
      provider,
      approve: true,
      brief: 'Identify missing inventory records',
      updatedAt: saved.updatedAt
    };
    const row = await post(url + '/objectives', request);
    assert.equal(row.status, 'queued');
    await app.close();
    app = null;
    await start();
    assert.deepEqual(calls, []);
    assert.equal(app.store.get('local_settings', row.id).status, 'queued');
    await post('/api/queue/settings', { paused: false });
    for (let i = 0; i < 500; i++) {
      const current = app.store.get('local_settings', row.id);
      if (['delivered', 'held'].includes(current.status)) break;
      if (interrupt && current.status === 'queued' && current.retryAt) {
        assert.equal(current.planRetries, 1);
        assert.equal(current.runId, null);
        assert.deepEqual(calls, ['scope']);
        app.store.put('local_settings', { ...current, retryAt: new Date(0).toISOString() });
      }
      if (scenario === 'readiness') {
        const job = app.store.all('queue')[0];
        if (job?.retryWorkerAt && Date.parse(job.retryWorkerAt) > Date.now()) {
          assert.deepEqual(calls, ['scope']);
          assert.equal(job.readinessRetries.length, 1);
          app.store.put('queue', { ...job, retryWorkerAt: new Date(0).toISOString() });
          await post('/api/queue/settings', { paused: false });
        }
      }
      await delay(30);
    }
    if (scenario === 'readiness') assert.equal(app.store.all('queue')[0].readinessRetries.length, 1);
    const result = app.store.get('local_settings', row.id);
    assert.equal(
      result.status,
      'delivered',
      JSON.stringify([
        result.reason,
        app.store.all('queue').map(j => j.reason),
        app.store.all('runs').map(r => r.error)
      ])
    );
    assert.deepEqual(
      calls,
      scenario === 'reconsider'
        ? ['scope', 'execute', 'review', 'execute', 'review']
        : interrupt
          ? ['scope', 'scope', 'execute', 'review', 'review']
          : ['scope', 'execute', 'review']
    );
    if (scenario === 'handoff')
      assert.deepEqual(app.store.get('runs', result.proof[0].buildRunId).testHandoff.requests, [
        'Can you run the test suite?'
      ]);
    assert.ok(result.proof[0].reviewRunId);
    assert.ok(result.proof[0].checksRunId);
    assert.equal(app.store.all('notifications').filter(n => n.title === 'Queue needs your attention').length, 0);
    assert.equal(result.ticketIds.length, 1);
    const ticket = app.store.get('tickets', result.ticketIds[0]);
    assert.ok(ticket.verified?.tree);
    assert.equal(ticket.objectiveGrant, null);
    const reply = { workspace, deliveryId: result.id, deliveryAt: result.updatedAt, acceptDelivery: true };
    const source = join(ticket.workCopy.path, 'inventory.mjs');
    const bytes = await readFile(source);
    await writeFile(source, '// wrong result');
    await post(url + '/objectives', reply, 'POST', 409);
    assert.equal(app.store.get('local_settings', row.id).acceptedAt, undefined);
    await writeFile(source, bytes);
    const review = app.store.get('runs', result.proof[0].reviewRunId);
    app.store.put('runs', { ...review, status: 'failed' });
    await post(url + '/objectives', reply, 'POST', 409);
    app.store.put('runs', review);
    const accepted = await post(url + '/objectives', reply);
    assert.ok(accepted.acceptedAt);
    assert.equal(app.store.get('tickets', ticket.id).status, 'review');
    await post(url + '/objectives', reply, 'POST', 409);
    await post('/api/queue/settings', { paused: true });
    const feedback = {
      ...request,
      brief: 'Show me which shelf needs restocking.',
      feedback: true,
      deliveryId: row.id,
      deliveryAt: accepted.updatedAt,
      deploy: false
    };
    await post(url + '/objectives', { ...feedback, workspace: 'work' }, 'POST', 403);
    const next = await post(url + '/objectives', feedback);
    assert.equal(next.feedbackFor, row.id);
    assert.equal(next.brief, feedback.brief);
    await post(url + '/objectives', feedback, 'POST', 409);
    assert.equal(await readFile(join(path, 'inventory.mjs'), 'utf8'), original);
  });

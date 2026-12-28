import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

test('paused adopted subscription goal survives restart, dispatches once and never edits the original', async t => {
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
  const workspace = 'personal',
    provider = 'codex';
  const worker = async ({ run, directory, onEvent, prompt }) => {
    calls.push(run.type);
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
      return { verdict: 'approve', summary: 'The strict comparison checks for null only.', criteria, findings: [] };
    }
    assert.equal(run.type, 'execute');
    assert.notEqual(directory, path);
    await writeFile(join(directory, 'inventory.mjs'), 'export const missing=value=>value===null;\n');
    onEvent({
      type: 'file_change',
      text: 'Edited inventory.mjs',
      changes: [{ path: 'inventory.mjs' }],
      status: 'completed'
    });
    return {
      outcome: 'completed',
      summary: 'Checked for null.',
      deliverables: [],
      questions: [],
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
      checkCodex: async () => ({ available: true }),
      getModels: async () => [],
      workers: { codex: worker }
    });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + app.server.address().port;
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  };
  cleanup.defer(() => app?.close());
  async function post(url, input, method = 'POST') {
    const res = await fetch(base + url, {
      method,
      headers: { 'X-Peyton-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    });
    const result = await res.json();
    assert.equal(res.status, 200, url + ' ' + JSON.stringify(result).slice(0, 200));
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
    await delay(30);
  }
  const result = app.store.get('local_settings', row.id);
  assert.equal(
    result.status,
    'delivered',
    JSON.stringify([result.reason, app.store.all('queue').map(j => j.reason), app.store.all('runs').map(r => r.error)])
  );
  assert.deepEqual(calls, ['scope', 'execute', 'review']);
  assert.equal(result.ticketIds.length, 1);
  const ticket = app.store.get('tickets', result.ticketIds[0]);
  assert.ok(ticket.verified?.tree);
  assert.equal(ticket.objectiveGrant, null);
  assert.equal(await readFile(join(path, 'inventory.mjs'), 'utf8'), original);
});

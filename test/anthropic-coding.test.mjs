import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { usageReport } from '../lib/ai-usage.mjs';
import { runAnthropic } from '../lib/anthropic.mjs';

const supported = process.platform === 'darwin' || (process.platform === 'linux' && existsSync('/usr/bin/bwrap'));
test(
  'one approved Claude phase stages an edit, observes a real failing suite, repairs it and bills every turn',
  { skip: !supported },
  async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-coding-')));
    const path = join(dir, 'rackbook');
    await mkdir(path);
    const original = 'export const overdue = days => false;\n';
    const source = join(path, 'recovery.mjs');
    await writeFile(source, original);
    await writeFile(
      join(path, 'recovery.test.mjs'),
      `import test from 'node:test';
import assert from 'node:assert/strict';
import { overdue } from './recovery.mjs';
test('allow seven days between backups', () => {
  assert.equal(overdue(7), false);
  assert.equal(overdue(8), true);
});
`
    );
    const model = 'claude-workshop-1',
      apiKey = 'synthetic-key-for-this-trial';
    const turns = [];
    const file = { path: 'recovery.mjs' };
    const call = (id, name, input) => ({ type: 'tool_use', id, name, input });
    const edit = (id, old_text, new_text) => call(id, 'replace_text', { ...file, old_text, new_text });
    const suite = id => call(id, 'run_tests', { runtime: 'node' });
    const replies = [
      [call('read', 'read_file', file)],
      [edit('edit', 'false', 'days >= 7'), suite('red')],
      [edit('repair', 'days >= 7', 'days > 7'), suite('green')],
      [
        {
          type: 'text',
          text: JSON.stringify({
            outcome: 'completed',
            summary: 'Flag backups older than seven days.',
            deliverables: ['Updated recovery.mjs.'],
            questions: [],
            evidence: {
              criteria: [{ id: 'AC1', status: 'met', evidence: 'Both boundary cases passed.' }],
              filesChanged: [file.path],
              commandsRun: [{ command: 'node --test', exitCode: 0 }]
            }
          })
        }
      ]
    ];
    async function messages(url, options) {
      const body = JSON.parse(options.body);
      const content = replies[turns.length];
      turns.push({ url, body, live: await readFile(source, 'utf8') });
      return Response.json({
        stop_reason: content[0].type === 'text' ? 'end_turn' : 'tool_use',
        content,
        usage: { input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100 }
      });
    }
    const app = createApp({
      dataDir: join(dir, 'workspace'),
      connectionOptions: { env: {} },
      checkCodex: async () => ({ available: false }),
      getModels: async () => [],
      workers: { anthropic: req => runAnthropic(req, messages) }
    });
    t.after(async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + app.server.address().port;
    const { csrf } = await (await fetch(origin + '/api/state')).json();
    async function post(url, input, status = 200) {
      const response = await fetch(origin + url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
        body: JSON.stringify(input)
      });
      const data = await response.json();
      assert.equal(response.status, status, url + ' ' + JSON.stringify(data).slice(0, 250));
      return data;
    }
    const project = await post('/api/projects', {
      name: 'Rackbook trial',
      path,
      workspace: 'personal',
      folderAccess: 'read-write',
      brief: 'Backup age alerts.'
    });
    await post('/api/provider-policies', { work: [], personal: ['anthropic'] });
    await post('/api/connections/anthropic', { apiKey, model, enabled: true });
    await post('/api/billing/rates', { rates: [{ model, inputUsd: 2, outputUsd: 10 }] });
    const ticket = await post('/api/tickets', {
      projectId: project.id,
      title: 'Report overdue backups',
      requirements: 'Implement overdue in recovery.mjs.',
      acceptance: 'Backups older than seven days trigger alerts.',
      provider: 'anthropic',
      phases: ['Build']
    });
    await post('/api/tickets/' + ticket.id + '/budget', { budgetUsd: 2 });
    const start = { type: 'execute', provider: 'anthropic', ticketId: ticket.id, accessMode: 'read-write' };
    const text = await post('/api/runs/quote', { ...start, accessMode: 'read-only' });
    assert.ok(!text.toolLoop);
    const legacy = await post('/api/runs/quote', { type: 'execute', ticketId: ticket.id });
    assert.equal(legacy.quoteKey, text.quoteKey, 'an old text request must not silently inherit project writes');
    await post('/api/runs', { ...start, approvePaid: true, quoteKey: text.quoteKey, approvedMaxUsd: 2 }, 409);
    const job = await post('/api/queue', { ...start, mode: 'one' });
    const queue = () => app.store.get('queue', job.id);
    for (let i = 0; i < 200 && queue().status === 'queued'; i++) await delay(15);
    assert.equal(queue().status, 'awaiting_approval', queue().reason);
    const endpoint = '/api/queue/' + job.id;
    const quote = await post(endpoint + '/estimate', {});
    assert.equal(quote.toolLoop, true);
    assert.equal(quote.maxRequests, 12);
    assert.equal(quote.reservationUsd, 1.3);
    assert.notEqual(quote.quoteKey, text.quoteKey);
    assert.equal(turns.length, 0);
    await post(endpoint + '/approve', {
      approvePaid: true,
      quoteKey: quote.quoteKey,
      maxUsd: quote.reservationUsd,
      expectedUpdatedAt: quote.expectedUpdatedAt
    });
    const current = () => app.store.all('runs').find(r => r.type === 'execute');
    for (let i = 0; i < 700; i++) {
      const run = current();
      if (run && run.status !== 'running') break;
      await delay(30);
    }
    const run = current();
    assert.equal(run?.status, 'succeeded', run?.error || queue().reason);
    assert.equal(turns.length, 4);
    for (const turn of turns) {
      assert.equal(turn.url, 'https://api.anthropic.com/v1/messages');
      assert.equal(turn.live, original);
      assert.ok(!JSON.stringify(turn.body).includes(apiKey));
    }
    const result = i => turns[i].body.messages.at(-1).content.at(-1).content;
    assert.match(result(1), /days => false/);
    assert.equal(JSON.parse(result(2)).passed, false);
    assert.equal(JSON.parse(result(3)).passed, true);
    assert.equal(await readFile(source, 'utf8'), original.replace('false', 'days > 7'));
    assert.equal(run.claimCheck?.passed, true);
    assert.equal(run.usage.inputTokens, 4000);
    assert.equal(run.billing.accountedUsd, 0.012);
    assert.equal(run.billing.uncertain, false);
    assert.equal(usageReport({ runs: [run], tickets: [ticket] }).total.aiCalls, 4);
    assert.ok(!JSON.stringify(run).includes(apiKey));
  }
);

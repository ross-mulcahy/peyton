import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chatSummary, chatPrompt, validateChatAnswer, SUMMARY_LIMIT, ticketCode } from '../lib/ask-peyton.mjs';
import { createApp } from '../server.mjs';

const project = { id: 'p', name: 'Mail client', brief: 'A desktop mail app.', autonomy: 'L3', workspace: 'work' };
const ticket = (id, patch = {}) => ({
  id,
  projectId: 'p',
  workspace: 'work',
  title: `Ticket ${id}`,
  status: 'ready',
  priority: 'medium',
  condition: '',
  questions: [],
  dependencies: [],
  baseline: { at: 'x' },
  requirements: 'Requirements '.repeat(20),
  acceptance: 'Acceptance '.repeat(20),
  phases: [{ id: `${id}-b`, name: 'Build', status: 'pending', assignment: { provider: 'codex' } }],
  ...patch
});

test('the summary leads with the owner’s to-do list and stays under its size cap', () => {
  const root = ticket('aaaaa1', { status: 'review', phases: [{ id: 'r', name: 'Build', status: 'completed' }] });
  const tickets = [
    root,
    ...Array.from({ length: 120 }, (_, i) => ticket(`b${String(i).padStart(5, '0')}`, { dependencies: ['aaaaa1'] }))
  ];
  const data = { tickets, runs: [], queue: [], projects: [project] };
  const summary = chatSummary({ project, data });
  assert.ok(JSON.stringify(summary).length <= SUMMARY_LIMIT);
  assert.equal(summary.yourToDo[0].code, ticketCode(root));
  assert.equal(summary.yourToDo[0].unblocks, 120);
  assert.equal(summary.openTickets.length, 121);
  // Asking about one ticket puts it and its neighbours first, in full.
  const scoped = chatSummary({ project, data, ticketId: tickets[5].id });
  assert.equal(scoped.askingAbout, ticketCode(tickets[5]));
  assert.ok(scoped.openTickets.slice(0, 2).some(t => t.code === ticketCode(tickets[5]) && t.requirements));
  const prompt = chatPrompt({
    summary: scoped,
    history: [{ role: 'owner', text: 'Earlier question' }],
    question: 'Why?'
  });
  assert.match(prompt, /PEYTON STATE/);
  assert.match(prompt, /Earlier question/);
  assert.match(prompt, /never tell the owner to grant permissions/);
});

test('answers keep only links to tickets in the summary, and review links only for reviewable tickets', () => {
  const summary = {
    openTickets: [
      { code: 'PT-AAAAA', status: 'Ready for your review' },
      { code: 'PT-BBBBB', status: 'Needs you' }
    ]
  };
  const reply = validateChatAnswer(
    {
      answer: ' Review the viewer first. ',
      links: [
        { code: 'PT-AAAAA', kind: 'review' },
        { code: 'PT-BBBBB', kind: 'review' },
        { code: 'PT-ZZZZZ', kind: 'open' },
        { code: 'PT-AAAAA', kind: 'open' },
        { kind: 'approve' }
      ]
    },
    summary
  );
  assert.equal(reply.answer, 'Review the viewer first.');
  assert.deepEqual(reply.links, [
    { code: 'PT-AAAAA', kind: 'review' },
    { code: 'PT-BBBBB', kind: 'open' }
  ]);
  assert.throws(() => validateChatAnswer({ answer: '' }, summary), /no answer/);
});

test('asking a question records a read-only chat run, keeps the conversation and changes nothing else', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-chat-'));
  let seen = null;
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async input => {
        seen = input;
        const code = input.prompt.match(/"code":"(PT-[A-Z0-9]{5})"/)[1];
        return {
          answer: 'Answer the question on this ticket.',
          links: [
            { code, kind: 'open' },
            { code: 'PT-NOPE0', kind: 'open' }
          ]
        };
      }
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const call = async (path, body) => {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const created = await call('/api/projects', { name: 'Chat fixture', workspace: 'personal' });
  const item = await call('/api/tickets', {
    projectId: created.id,
    title: 'Star messages',
    requirements: 'r',
    acceptance: 'a',
    phases: ['Build'],
    provider: 'codex'
  });
  const before = JSON.stringify(app.store.get('tickets', item.id));
  const result = await call(`/api/projects/${created.id}/chat`, {
    question: 'What do you need from me?',
    ticketId: item.id
  });
  assert.equal(result.turns.length, 2);
  assert.equal(result.turns[1].text, 'Answer the question on this ticket.');
  assert.deepEqual(
    result.turns[1].links.map(l => l.ticketId),
    [item.id]
  );
  assert.equal(result.allowanceUsd, 0.25);
  const run = app.store.all('runs').find(r => r.type === 'chat');
  assert.equal(run.status, 'succeeded');
  assert.equal(run.allowEdits, false);
  assert.equal(seen.run.type, 'chat');
  assert.match(seen.directory, /scratch[/\\]chat$/);
  assert.equal(JSON.stringify(app.store.get('tickets', item.id)), before);
  assert.equal((await call(`/api/projects/${created.id}/chat`)).turns.length, 2);
  assert.equal((await call(`/api/projects/${created.id}/chat/clear`, {})).turns.length, 0);
});

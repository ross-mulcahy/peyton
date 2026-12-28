import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server.mjs';

// A workspace after months of use: 300 tickets and 3,000 runs with realistic
// context snapshots and event logs. The board must stay responsive.
const TICKETS = 300,
  RUNS_PER_TICKET = 10;

async function largeWorkspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-scale-'));
  const app = createApp({
    dataDir: join(dir, 'data'),
    checkCodex: async () => ({ available: false, message: 'offline' }),
    connectionOptions: { env: {} }
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const project = app.store.put('projects', {
    id: randomUUID(),
    name: 'Scale fixture',
    workspace: 'work',
    brief: 'Synthetic',
    context: {},
    decisions: [],
    path: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const filler = 'x'.repeat(2000),
    at = new Date().toISOString();
  app.store.atomic(() => {
    for (let i = 0; i < TICKETS; i++) {
      const ticket = app.store.newTicket(project, {
        title: `Ticket ${i}`,
        requirements: 'Synthetic requirement',
        acceptance: 'Synthetic acceptance'
      });
      for (let r = 0; r < RUNS_PER_TICKET; r++)
        app.store.put('runs', {
          id: randomUUID(),
          type: 'execute',
          provider: 'deepseek',
          projectId: project.id,
          ticketId: ticket.id,
          phaseId: ticket.phases[0].id,
          status: 'succeeded',
          startedAt: at,
          endedAt: at,
          billing: { accountedUsd: 0.01, uncertain: false },
          usage: { inputTokens: 100, outputTokens: 10 },
          events: Array.from({ length: 50 }, () => ({ type: 'agent_message', text: filler.slice(0, 200), at })),
          context: { project, ticket, notes: filler },
          result: { outcome: 'completed', summary: filler }
        });
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

test('board state stays fast with a large history and is reused while nothing changes', async t => {
  const { app, base } = await largeWorkspace(t);
  let started = performance.now();
  const first = await (await fetch(base + '/api/state')).json();
  const cold = performance.now() - started;
  assert.equal(first.tickets.length, TICKETS);
  assert.equal(first.runs.length, TICKETS * RUNS_PER_TICKET);
  const ticketId = first.tickets[0].id;
  assert.equal(first.spending[ticketId].spentUsd, 0.1);
  assert.equal(first.spending[ticketId].inputTokens, 1000);
  const oldest = first.runs[0];
  assert.equal(oldest.deferredEvents, 50);
  assert.deepEqual(oldest.events, []);
  assert.equal(first.runs.at(-100).events.length, 50);
  const activity = await fetch(base + '/api/runs/' + oldest.id + '/activity');
  assert.equal(activity.status, 200);
  assert.deepEqual((await activity.json()).events, app.store.get('runs', oldest.id).events);
  assert.equal((await fetch(base + '/api/runs/' + randomUUID() + '/activity')).status, 404);

  const reads = { runs: 0 },
    all = app.store.all;
  app.store.all = (table, options) => {
    if (table === 'runs') reads.runs++;
    return all(table, options);
  };
  started = performance.now();
  await (await fetch(base + '/api/state')).json();
  const warm = performance.now() - started;
  assert.equal(reads.runs, 0, 'an unchanged workspace should not re-read run history');
  // Generous bounds: these catch quadratic regressions, not small slowdowns.
  assert.ok(cold < 8000, `cold state took ${Math.round(cold)} ms`);
  assert.ok(warm < cold, `warm state (${Math.round(warm)} ms) should be cheaper than cold (${Math.round(cold)} ms)`);
});

test('the background decision pump does not rescan tickets while the workspace is idle', async t => {
  const { app } = await largeWorkspace(t);
  await new Promise(resolve => setTimeout(resolve, 600));
  let scans = 0;
  const all = app.store.all;
  app.store.all = (table, options) => {
    if (table === 'tickets') scans++;
    return all(table, options);
  };
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.ok(scans <= 1, `expected at most one ticket scan in 1.5 s of idle time, saw ${scans}`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { codexActivity } from '../lib/workers.mjs';
import { runProgress, activityLabel, providerIssue } from '../public/run-status.js';
import { progressContent } from '../public/progress.js';

const start = '2026-12-03T20:00:00.000Z';
const at = seconds => new Date(Date.parse(start) + seconds * 1000).toISOString();
const running = events => ({
  id: 'run',
  phaseId: 'draft',
  phaseName: 'Draft',
  status: 'running',
  provider: 'codex',
  effort: 'low',
  startedAt: start,
  events
});
test('Codex action starts, finishes and plans retain public lifecycle data without tool output or reasoning', () => {
  const command = {
    id: 'command-1',
    type: 'command_execution',
    command: 'node --test',
    status: 'in_progress',
    aggregated_output: 'private tool output'
  };
  const began = codexActivity({ type: 'item.started', item: command });
  assert.equal(began.status, 'in_progress');
  assert.equal(began.itemId, 'command-1');
  assert.equal(began.text, 'node --test');
  assert.ok(!JSON.stringify(began).includes('private tool output'));
  const finished = codexActivity({ type: 'item.completed', item: { ...command, status: 'completed', exit_code: 1 } });
  assert.equal(finished.exitCode, 1);
  assert.equal(activityLabel(finished), 'Action failed');
  assert.equal(codexActivity({ type: 'item.completed', item: { type: 'reasoning', text: 'private reasoning' } }), null);
  const plan = codexActivity({
    type: 'item.updated',
    item: {
      type: 'todo_list',
      items: [
        { text: 'Inspect files', completed: true },
        { text: 'Run checks', completed: false }
      ]
    }
  });
  assert.deepEqual(plan.items, [
    { text: 'Inspect files', completed: true },
    { text: 'Run checks', completed: false }
  ]);
});

test('one activity entry per action, with real failure evidence and distinct repeated commands', () => {
  const run = running([
    { type: 'command_execution', itemId: 'a', status: 'in_progress', text: 'node --test', at: at(1) },
    { type: 'command_execution', itemId: 'a', status: 'completed', exitCode: 0, text: 'node --test', at: at(3) },
    { type: 'command_execution', itemId: 'b', status: 'in_progress', text: 'node --test', at: at(5) }
  ]);
  const progress = runProgress(run, Date.parse(at(10)));
  assert.equal(progress.timeline.length, 2);
  assert.equal(progress.current.itemId, 'b');
  assert.equal(activityLabel(progress.current), 'Running command');
  assert.equal(progress.elapsed, '10s');
  assert.equal(progress.lastActivity, '5s ago');
});

test('quiet workers are distinct from provider errors and completed or cancelled attempts', () => {
  const run = running([{ type: 'request', text: 'Sent', at: at(1) }]);
  assert.equal(runProgress(run, Date.parse(at(60))).status, 'Working');
  assert.equal(runProgress(run, Date.parse(at(61))).status, 'No recent activity');
  run.events.push({ type: 'error', text: 'Model is at capacity', at: at(62) });
  assert.equal(runProgress(run, Date.parse(at(130))).status, 'Waiting for provider');
  run.events.push({ type: 'command_execution', status: 'in_progress', at: at(131) });
  assert.equal(providerIssue(run), null);
  assert.equal(runProgress(run, Date.parse(at(132))).status, 'Working');
  const cancelled = { ...run, status: 'cancelled', endedAt: at(140) };
  assert.equal(runProgress(cancelled, Date.parse(at(300))).status, 'Cancelled');
  assert.equal(runProgress(cancelled, Date.parse(at(300))).elapsed, '2m 20s');
  assert.equal(runProgress(cancelled, Date.parse(at(300))).quiet, false);
  assert.equal(
    runProgress({ ...cancelled, status: 'succeeded', result: { outcome: 'needs_input', questions: ['Which format?'] } })
      .status,
    'Needs your answer'
  );
});

test('reported plan survives an event window rolling over and never invents next steps', () => {
  const run = {
    ...running([]),
    plan: [
      { text: 'Inspect', completed: true },
      { text: 'Verify', completed: false }
    ]
  };
  assert.equal(runProgress(run).nextStep, 'Verify');
  assert.deepEqual(runProgress(running([])).plan, []);
  assert.equal(runProgress(running([])).nextStep, null);
});

test('progress renders untrusted activity as text and exposes connection and DeepSeek limitations', () => {
  const run = {
    ...running([{ type: 'agent_message', text: '<img src=x onerror=alert(1)>', at: at(1) }]),
    model: '<script>bad</script>'
  };
  const ticket = {
    phases: [
      { id: 'draft', name: '<Draft>', status: 'pending' },
      { id: 'verify', name: 'Verify', status: 'pending' }
    ]
  };
  const html = progressContent(run, ticket, { now: Date.parse(at(10)), disconnected: true });
  assert.ok(html.includes('Connection to Peyton lost'));
  assert.ok(html.includes('aria-current="step"'));
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  const deepseek = progressContent({ ...run, provider: 'deepseek' }, null, { now: Date.parse(at(10)) });
  assert.ok(deepseek.includes('does not provide intermediate steps'));
});

test('answered questions and completed human verification clear stale needs-answer progress', () => {
  const run = {
    ...running([]),
    status: 'succeeded',
    endedAt: at(20),
    result: { outcome: 'needs_input', questions: ['Confirm the demo UI.'], summary: 'GUI verification was pending.' }
  };
  const ticket = {
    phases: [{ id: 'draft', status: 'pending', name: 'Verify', evidence: '' }],
    questions: [{ runId: run.id, answer: 'Confirmed the demo actions.' }]
  };
  assert.equal(runProgress(run, Date.parse(at(30)), ticket).status, 'Answers saved');
  ticket.phases[0].status = 'completed';
  ticket.phases[0].evidence = 'User confirmed the demo interactions; backend checks passed.';
  const progress = runProgress(run, Date.parse(at(30)), ticket);
  assert.equal(progress.status, 'Phase complete');
  const html = progressContent(run, ticket, { now: Date.parse(at(30)) });
  assert.ok(html.includes(ticket.phases[0].evidence));
  assert.ok(!html.includes('GUI verification was pending.'));
  assert.equal(
    runProgress(run, Date.parse(at(30))).status,
    'Needs your answer',
    'Run without ticket context keeps its original outcome'
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decisionGroups,
  answerGroup,
  reusePreferences,
  currentPreferences,
  forgetPreference
} from '../lib/decision-groups.mjs';
import { replanFor, replanNote } from '../lib/replanning.mjs';
import { outcomeScope } from '../lib/mission-budget.mjs';
import { homeDecisions, groupDialog, replanMarkup } from '../public/mission-insights.js';

const project = { id: 'p', workspace: 'personal', autonomy: 'L4' };
const ticket = (id, question = 'Which date format should we use?', answer = '') => ({
  id,
  projectId: 'p',
  workspace: 'personal',
  title: 'Example <' + id + '>',
  status: 'ready',
  condition: 'needs_input',
  revision: 1,
  questions: [{ id: 'q' + id, question, answer, runId: 'run' }]
});

test('AU-25 plans isolate a failing observation, retain every criterion and escape untrusted check details', () => {
  const t = { ...ticket('a'), acceptance: 'AC1: Visible headline in viewport\nAC2: Keyboard navigation\nAC3: Search' };
  const plan = replanFor(
    t,
    { id: 'failed', report: { checks: [{ passed: false, error: '<script> headline-in-frame' }] } },
    'native_assertion'
  );
  assert.match(plan.alternative, /scrolled/);
  assert.equal(plan.steps.length, 3);
  assert.deepEqual(
    plan.steps.flatMap(s => s.criteria),
    t.acceptance.split('\n')
  );
  assert.match(replanNote(plan), /failed/);
  assert.doesNotMatch(String(replanMarkup(plan)), /<script>/);
  assert.match(replanFor(t, null, 'desktop').alternative, /negative control/);
  assert.match(replanFor(t, null, 'repeated_rejections').steps[0].detail, /owner feedback/);
});
test('AU-26 consolidated display questions show their sources, preserve project isolation and abstain on conflict', () => {
  const a = ticket('a'),
    b = ticket('b', 'What date format do you prefer?');
  const other = { ...ticket('x', undefined, 'Other'), workspace: 'work' };
  const peers = [a, b, other, { ...other, projectId: 'x', workspace: 'personal' }];
  const p = {
    ...project,
    decisions: [
      { id: 'old', text: 'Date format: US' },
      { id: 'new', text: 'Date format: ISO', supersedes: 'old' }
    ]
  };
  const [group] = decisionGroups(p, peers);
  assert.equal(group.targets.length, 2);
  assert.equal(group.recommendation.decisionId, 'new');
  assert.equal(group.reusable, false);
  assert.equal(
    homeDecisions(
      [a, b].map(ticket => ({ ticket })),
      { projects: [p], decisionGroups: [{ ...group, projectId: p.id }] },
      'personal'
    ).length,
    1
  );
  assert.match(String(groupDialog(group)), /Example &lt;a&gt;/);
  const [conflict] = decisionGroups(p, [...peers, ticket('y', undefined, 'European')]);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.recommendation, null);
  assert.doesNotMatch(String(groupDialog(conflict)), /name="remember"/);
});
test('AU-26 project-wide choices can be shared manually but approvals, spending and contextual requests stay separate', () => {
  for (const q of [
    'Do you approve this screenshot for the project?',
    'Confirm payment for this project?',
    'Can we send it for this project?',
    'Which date format should we use for the export?'
  ]) {
    const groups = decisionGroups(project, [ticket('a', q), ticket('b', q)]);
    assert.equal(groups.length, 2);
    assert.ok(groups.every(g => !g.groupable && !g.key));
  }
  const q = 'What project-wide name should appear in titles?';
  const [shared] = decisionGroups(project, [ticket('a', q), ticket('b', q)]);
  assert.equal(shared.targets.length, 2);
  assert.equal(shared.key, '');
});
test('AU-26 only in-scope live L4 work can reuse explicit defaults and a correction, hold or revocation invalidates them', () => {
  const source = ticket('source'),
    next = ticket('next');
  const rows = { projects: [project], tickets: [source], local_settings: [], runs: [] };
  const store = {
    atomic: f => f(),
    all: k => rows[k],
    where: k => rows[k],
    get: (k, id) => rows[k].find(r => r.id === id),
    put: (k, row) => {
      rows[k] = rows[k].filter(r => r.id !== row.id).concat(row);
    }
  };
  const job = { id: 'j', status: 'running', mode: 'continue', activeRunId: 'run' };
  const mission = {
    level: 'L4',
    status: 'running',
    scope: outcomeScope(project),
    ticketIds: ['next'],
    startedAt: new Date().toISOString(),
    limits: { maxTokens: 1000, maxMinutes: 2 }
  };
  const app = {
    store,
    findRun: () => null,
    queue: { current: id => (id === 'next' ? job : null), preferences: () => ({}) },
    autopilot: { status: () => mission }
  };
  const [g] = decisionGroups(project, [source]);
  assert.throws(() => answerGroup(app, 'p', { version: g.version, remember: true, answer: 'Allow access' }));
  answerGroup(app, 'p', { version: g.version, remember: true, answer: 'YYYY-MM-DD' });
  rows.tickets.push(next);
  const attempt = () => reusePreferences(app, next, { id: 'run', queueId: 'j' });
  attempt();
  assert.equal(next.questions[0].answer, '');
  source.decisionReviews[0].status = 'applied';
  job.manualPause = true;
  attempt();
  assert.equal(next.questions[0].answer, '');
  job.manualPause = false;
  mission.ticketIds = ['source'];
  attempt();
  assert.equal(next.questions[0].answer, '');
  mission.ticketIds = ['next'];
  attempt();
  assert.equal(next.questions[0].answerOrigin, 'project_context');
  assert.equal(next.questions[0].answerSources[0].ticketId, 'source');
  assert.equal(next.decisionReviews[0].status, 'pending');
  const [saved] = currentPreferences(project, rows.tickets, rows.local_settings);
  source.questions[0].answer = 'Other';
  assert.equal(currentPreferences(project, rows.tickets, rows.local_settings)[0].current, false);
  assert.equal(decisionGroups(project, [source, ticket('z')], rows.local_settings)[0].reusable, false);
  forgetPreference(app, 'p', saved);
  assert.deepEqual(currentPreferences(project, rows.tickets, rows.local_settings), []);
});

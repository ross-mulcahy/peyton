import test from 'node:test';
import assert from 'node:assert/strict';
import { goalMissions, goalRoadmap, prioritizeGoalJobs } from '../lib/goal-roadmap.mjs';
import { createGoalBuild } from '../public/goal-build.js';

const ticket = (id, dependencies = []) => ({
  id,
  dependencies,
  title: 'Build ' + id,
  projectId: 'p',
  goalRunId: 'plan',
  goalGraph: true,
  revision: 1,
  questions: [],
  phases: [{ status: 'pending' }],
  status: 'ready'
});
const tickets = [
  ticket('start'),
  ticket('short', ['start']),
  ticket('long', ['start']),
  ticket('next', ['long']),
  ticket('join', ['short', 'next']),
  ticket('finish', ['join'])
];
const mission = {
  status: 'running',
  runId: 'm',
  projectId: 'p',
  goalRunId: 'plan',
  ticketIds: tickets.map(t => t.id)
};
const verified = ticket => ({
  ...ticket,
  status: 'review',
  verified: { revision: 1 },
  workCopy: { status: 'active', path: '/copy' },
  phases: [{ status: 'completed' }]
});
const jobs = tickets.map(({ id }) => ({ ticketId: id, projectId: 'p', missionId: 'm', status: 'blocked', runIds: [] }));

test('forks, joins and delivery form milestones without modifying the dependency graph', () => {
  const { milestones, paths } = goalRoadmap(tickets);
  assert.deepEqual(milestones, [
    { checkpoint: 'start', epics: [] },
    { checkpoint: 'join', epics: [['short'], ['long', 'next']] },
    { checkpoint: 'finish', epics: [] }
  ]);
  assert.deepEqual(
    paths.map(x => x.remaining),
    [5, 3, 4, 3, 2, 1]
  );
  assert.equal(paths[0].next, 'long');
  assert.equal(paths.at(-1).next, null);
  const chain = Array.from({ length: 64 }, (_, i) => ticket(String(i), i ? [String(i - 1)] : []));
  const serial = goalRoadmap(chain);
  assert.equal(serial.milestones.length, 13);
  assert.deepEqual(
    serial.milestones.flatMap(m => [...m.epics.flat(), m.checkpoint]),
    chain.map(t => t.id)
  );
  const wide = chain.slice(0, 63).map(t => ticket(t.id));
  const fan = goalRoadmap([
    ...wide,
    ticket(
      'end',
      wide.map(t => t.id)
    )
  ]);
  assert.equal(fan.milestones[0].epics.length, 63);
  assert.equal(fan.paths[0].remaining, 2);
  assert.equal(goalRoadmap([...chain, ticket('extra', ['63'])]), null);
});

test('historic goals recover live progress, critical path and wait reasons without changing the saved mission', () => {
  const current = [verified(tickets[0]), ...tickets.slice(1)];
  const queue = [...jobs];
  queue[1] = { ...queue[1], status: 'running' };
  const [view] = goalMissions([mission], current, queue, false);
  assert.equal(mission.roadmap, undefined);
  assert.deepEqual(view.roadmap, goalRoadmap(tickets));
  assert.deepEqual(view.progress.counts, { running: 1, ready: 1, waiting: 3, verified: 1, held: 0 });
  assert.deepEqual(view.progress.rows[4].waitingFor, ['short', 'next']);
  assert.deepEqual(view.progress.criticalPath, ['long', 'next', 'join', 'finish']);
  assert.deepEqual(view.progress.milestones, [
    { verified: 1, total: 1 },
    { verified: 0, total: 4 },
    { verified: 0, total: 1 }
  ]);
  const paused = goalMissions([mission], current, queue, true)[0].progress;
  assert.equal(paused.counts.held, 4);
  assert.equal(paused.rows[2].reason, 'Queue paused');
  queue[2] = { ...queue[2], status: 'paused', reason: 'Missing dependency' };
  const held = goalMissions([mission], current, queue, false)[0].progress;
  assert.equal(held.counts.held, 1);
  assert.equal(held.rows[2].reason, 'Missing dependency');
  const done = tickets.map(verified);
  const complete = goalMissions([mission], done, [], false)[0].progress;
  assert.equal(complete.counts.verified, 6);
  assert.deepEqual(complete.criticalPath, []);
  done[2].revision++;
  const stale = goalMissions([mission], done, queue, false)[0].progress;
  assert.equal(stale.counts.verified, 2);
  assert.deepEqual(stale.criticalPath, ['long', 'next', 'join', 'finish']);
  done[0].workCopy = null;
  assert.equal(goalMissions([mission], done, queue, false)[0].progress.counts.verified, 0);
  const legacy = tickets.map(t => ({ ...verified(t), goalGraph: undefined, workCopy: undefined }));
  assert.equal(goalMissions([mission], legacy, queue, false)[0].progress.counts.verified, 6);
});

test('missing, foreign and disconnected tickets leave historic missions unprojected', () => {
  for (const plan of [
    tickets.slice(1),
    [...tickets.slice(0, -1), ticket('finish')],
    [{ ...tickets[0], projectId: 'q' }, ...tickets.slice(1)]
  ])
    assert.equal(goalMissions([mission], plan, [], false)[0], mission);
  assert.equal(goalRoadmap([ticket('a', ['b']), ticket('b', ['a'])]), null);
  assert.equal(goalRoadmap([ticket('a'), ticket('a')]), null);
  assert.equal(goalRoadmap([ticket('a'), ticket('b', ['a', 'a'])]), null);
});

test('fresh dispatch favours the longer path while preserving unrelated queue positions and every fourth FIFO turn', () => {
  const saved = { ...mission, roadmap: goalRoadmap(tickets) };
  const byId = new Map(tickets.map(t => [t.id, t]));
  byId.set('start', verified(tickets[0]));
  const short = jobs[1],
    long = jobs[2],
    blocked = jobs[3],
    peer = { ...jobs[1], projectId: 'peer', missionId: 'other' };
  const order = (candidate, started = 1, priority = () => 1) => {
    const runnable = [short, peer, blocked, candidate];
    const history = Array.from({ length: started }, (_, i) => ({ ...jobs[i], runIds: ['build', 'review'] }));
    prioritizeGoalJobs(runnable, [...history, ...runnable], byId, () => saved, priority);
    return runnable;
  };
  assert.deepEqual(order(long), [long, peer, blocked, short]);
  assert.deepEqual(order(long, 3), [short, peer, blocked, long]);
  assert.deepEqual(order(long, 4), [long, peer, blocked, short]);
  assert.equal(order(long, 1, j => (j === long ? -2 : 1))[0], short);
  for (const patch of [{ manualPause: true }, { runIds: ['repair'] }, { missionId: 'old' }])
    assert.equal(order({ ...long, ...patch })[0], short);
  byId.set('start', tickets[0]);
  assert.equal(order(long)[0], short);
});

test('goal panel shows the longest branch, milestone progress and escaped ticket titles', () => {
  const plan = [verified(tickets[0]), ...tickets.slice(1)];
  plan[2] = { ...plan[2], title: '<img src=secret>' };
  const [view] = goalMissions([mission], plan, jobs, false);
  const state = { workspace: 'personal', data: { tickets: plan } };
  const ui = createGoalBuild({ state });
  const project = { id: 'p', goalProject: true, workspace: 'personal' };
  const markup = String(ui.view([{ project, mission: view, total: 6, verified: 0 }], []));
  assert.match(markup, /1 of 6 tickets verified/);
  assert.match(markup, /1 of 3 milestones verified/);
  assert.match(markup, /Longest remaining path · 4 tickets/);
  assert.match(markup, /#3 → #4 → #5 → #6/);
  assert.match(markup, /Needs #2, #4/);
  assert.match(markup, /&lt;img src=secret&gt;/);
  assert.doesNotMatch(markup, /<img/);
});

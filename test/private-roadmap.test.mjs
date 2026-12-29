import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../lib/store.mjs';
import { createProviders } from '../lib/providers.mjs';
import { planFeatures, planningWorker } from '../lib/goal-features.mjs';
import { projectHistory } from '../public/project-history.js';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import {
  privateSaveObserver,
  saveSample,
  assessRoadmap,
  discovery,
  chooseDiscovery,
  nextReviewAt,
  weeklyPermission
} from '../lib/private-roadmap.mjs';

const day = 86400000;
const at = new Date().toISOString();
const since = new Date(Date.now() - 10 * day).toISOString();
const sample = { days: 2, attempts: 10, succeeded: 8, conflicts: 2 };
const idea = { change: 'Compare edits', benefit: 'Keep both versions.', measure: 'View both changes together.' };
const row = {
  id: 'project-objective:r',
  projectId: 'p',
  workspace: 'work',
  release: 'current',
  runId: 'owner',
  provider: 'codex',
  grantId: null,
  status: 'delivered',
  verifiedAt: at,
  ownership: { weeklySince: since, renew: true },
  proof: [{ tree: 'tree' }],
  product: { outcome: { task: 'Save costs', steps: [{ value: 'Saved.' }] }, ideas: [idea] },
  dismissedIdeas: [{ index: 0 }]
};
const site = {
  id: 'project-site:p',
  workspace: 'work',
  projectId: 'p',
  active: row.release,
  objectiveId: row.id,
  status: 'healthy',
  outcomeWatch: { passed: 3, missed: 0, streak: 3 }
};
const project = { id: 'p', workspace: 'work', brief: 'Manage home energy costs.' };
async function setup(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'private-roadmap-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  store.put('projects', project);
  for (const entry of [row, site, { id: 'review:work', enabled: true, provider: 'codex' }])
    store.put('local_settings', entry);
  return store;
}

test('save totals belong to a live, enrolled release and exclude stale, denied and cross-space requests', async t => {
  const store = await setup(t);
  const pointer = {
    active: row.release,
    tracking: JSON.stringify({ id: row.id, release: row.release, tree: 'tree', runId: 'owner' })
  };
  const observe = privateSaveObserver(store, 'p', { pointer: () => pointer });
  assert.equal(observe('staged'), undefined);
  for (const status of [200, 401, 409, 403, 500, 507]) observe(row.release)(status);
  const expected = { days: 1, attempts: 3, succeeded: 1, conflicts: 1 };
  assert.deepEqual(saveSample(store, row, Date.now()), expected);
  assert.equal(saveSample(store, row, Date.now() + 7 * day).attempts, 0);
  assert.equal(saveSample(store, { ...row, workspace: 'personal' }, Date.now()).attempts, 0);
  const finish = observe(row.release);
  store.put('local_settings', { ...row, ownership: { ...row.ownership, stoppedAt: at } });
  finish(200);
  assert.equal(observe(row.release), undefined);
  for (const overrides of [
    { workspace: 'personal' },
    { grantId: 'paid' },
    { ownership: { weeklySince: since } },
    { runId: 'other' },
    { status: 'withdrawn' }
  ]) {
    store.put('local_settings', { ...row, ...overrides });
    assert.equal(observe(row.release), undefined);
  }
  store.put('local_settings', row);
  store.put('local_settings', { ...row, id: 'project-objective:new', status: 'queued' });
  assert.equal(observe(row.release), undefined);
  assert.deepEqual(saveSample(store, row, Date.now()), expected);
  const entry = store.get('local_settings', 'private-saves:p');
  assert.deepEqual(Object.keys(entry.days[0]).sort(), ['attempts', 'conflicts', 'day', 'succeeded']);
  store.put('local_settings', { ...entry, days: [...entry.days, ...entry.days] });
  assert.equal(saveSample(store, row, Date.now()), null);
});

test('target only repeated conflict signals and pause after two comparable releases without a gain', () => {
  const now = Date.now();
  const assess = (current, misses = 0, release = 'prior') =>
    assessRoadmap(
      { ...row, ownership: { ...row.ownership, trial: { release, misses, baseline: sample } } },
      current,
      now
    );
  assert.equal(assess(null).target, null);
  assert.equal(assess({ ...sample, days: 1 }).target, null);
  assert.equal(assess({ ...sample, days: 1 }).outcome, 'insufficient');
  assert.equal(assess({ ...sample, attempts: 4, succeeded: 2 }).target, null);
  assert.equal(assess({ ...sample, attempts: 11 }).target, null);
  assert.equal(assess(sample, 1, row.release).misses, 0);
  assert.equal(assess(sample).target, 'saveSuccess');
  assert.equal(assess(sample).outcome, 'stable');
  const gain = assess({ ...sample, succeeded: 10, conflicts: 0 }, 1);
  assert.equal(gain.changePp, 20);
  assert.equal(gain.misses, 0);
  const second = assess({ ...sample, succeeded: 6, conflicts: 4 }, 1);
  assert.equal(second.outcome, 'declined');
  assert.equal(second.target, null);
  assert.equal(Date.parse(second.cooldownUntil), now + 28 * day);
  const unchanged = {
    ...row,
    ownership: { ...row.ownership, trial: { release: 'prior', misses: 1, baseline: sample } },
    roadmapReviews: [{ ...second, since }]
  };
  assert.equal(assessRoadmap(unchanged, sample, now + 7 * day).cooldownUntil, second.cooldownUntil);
  assert.equal(assessRoadmap(unchanged, sample, now + 28 * day).target, 'saveSuccess');
  const ownership = weeklyPermission({ ...row, ownership: { ...row.ownership, cooldownUntil: second.cooldownUntil } });
  assert.equal(assessRoadmap({ ownership }, sample, now + 27 * day).target, null);
  assert.equal(assessRoadmap({ ownership }, sample, now + 28 * day).target, 'saveSuccess');
  assert.deepEqual(
    [0, 1, 2, 3, 5].map(n => (Date.parse(nextReviewAt(at, n)) - Date.parse(at)) / day),
    [7, 7, 14, 28, 28]
  );
});

test('a fresh private review can renew exhausted suggestions without resurrecting used outcomes', async t => {
  const store = await setup(t);
  const { outline, evidence } = discovery(
    { ...project, path: 'PRIVATEFOLDER' },
    [row],
    { ...site, secret: 'PRIVATEDATA' },
    assessRoadmap(row, sample, Date.now())
  );
  assert.deepEqual(evidence.suggestions, []);
  assert.deepEqual(outline.retired, [idea.change]);
  const proposal = {
    title: 'Keep my draft on a save conflict',
    requirements: 'Keep recent edits available to compare.',
    acceptance: '1. Show the draft after a conflict.'
  };
  const worker = async ({ run, credentials, onEvent, prompt }) => {
    assert.equal(run.workspace, 'work');
    assert.equal(run.allowEdits, false);
    assert.equal(credentials, null);
    assert.match(prompt, /Manage home energy costs/);
    assert.match(prompt, /"target":"saveSuccess"/);
    assert.doesNotMatch(prompt, /PRIVATEFOLDER|PRIVATEDATA/);
    onEvent({ type: 'usage', usage: { input_tokens: 22, output_tokens: 8 } });
    return { tickets: [{ ...proposal, title: 'Compare edits!' }, proposal] };
  };
  const app = {
    store,
    providers: createProviders({ codex: worker }, {}),
    allowedProviders: space => (space === 'work' ? ['codex'] : []),
    active: new Map()
  };
  const runId = 'review',
    request = {
      p: project,
      state: {},
      privateReview: { runId, outline, objectiveId: row.id, beforeStart: () => assert.ok(app.active.has(runId)) }
    };
  const planner = planningWorker(app, 'work');
  assert.equal(planningWorker(app, 'personal'), undefined);
  const result = await planFeatures(app, request, planner, new AbortController(), at, [], evidence);
  assert.equal(result.tokens, 30);
  assert.equal(app.active.size, 0);
  const selection = chooseDiscovery(result.items, [row]);
  assert.equal(selection.change, proposal.title);
  assert.equal(chooseDiscovery([{ ...result.items[0], acceptance: 'VIEW BOTH changes together!' }], [row]), undefined);
  assert.equal(chooseDiscovery(result.items, [row, { ownership: { proposal: selection } }]), undefined);
  const run = store.get('runs', runId);
  assert.equal(run.privateObjective, row.id);
  assert.equal(run.privateProposals.length, 1);
  const review = { at, status: 'chosen', runId, proposal: selection, target: 'saveSuccess', current: sample };
  const history = projectHistory(
    {
      projects: [project],
      runs: [run],
      tickets: [],
      objectives: [{ ...row, roadmapReviews: [review] }],
      projectSites: [{ ...site, databaseRecoveries: [{ at, snapshotAt: since }] }]
    },
    'work',
    project.id
  );
  const decision = history.entries.find(e => e.title === 'Weekly results review');
  assert.equal(decision.run.id, runId);
  assert.match(decision.detail, /8 of 10 saves/);
  assert.match(decision.detail, /Keep my draft/);
  assert.ok(history.entries.some(e => e.title === 'App database restored'));
});

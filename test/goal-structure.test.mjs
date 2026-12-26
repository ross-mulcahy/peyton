import test from 'node:test';
import assert from 'node:assert/strict';
import { structureGoal, checkExecutionPlan, identifyChanges, proposeSplit } from '../lib/goal-structure.mjs';
import { goalDraft, goalDependencies } from '../lib/goal-plan.mjs';

const project = { brief: 'Build a working app', goalWeb: true };
const draft = (dependsOn, count = 1) => ({
  title: 'Search',
  requirements: 'Implement search',
  riskFirst: '',
  dependsOn,
  acceptance: Array.from({ length: count }, (_, i) => 'AC' + (i + 1) + ': Find item ' + i).join('\n')
});
const runFor = (tickets, maxTokens = 10000000) => ({
  startedAt: new Date().toISOString(),
  goal: { maxTokens, maxMinutes: 120 },
  result: { tickets }
});

test('split graph preserves a fan-out, joins, every criterion and the single real-delivery gate', () => {
  const plan = runFor([draft([], 10), draft([1]), draft([1]), draft([2, 3], 11)]);
  const original = structuredClone(plan);
  const { tickets, changes } = structureGoal(plan, project, 10);
  assert.deepEqual(
    tickets.map(t => t.dependsOn),
    [[], [1], [2], [2], [3, 4], [5]]
  );
  assert.equal(tickets[1].acceptance, plan.result.tickets[0].acceptance);
  assert.equal(tickets.at(-1).acceptance, plan.result.tickets.at(-1).acceptance);
  assert.deepEqual(plan, original);
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const state = identifyChanges(changes, ids);
  assert.deepEqual(state.restructures, [
    { original: 1, reason: 'large', prepId: 'a', integrationId: 'b' },
    { original: 4, reason: 'large', prepId: 'e', integrationId: 'f' }
  ]);
  const saved = { ...plan, importedTicketIds: ids, ...state };
  assert.deepEqual(checkExecutionPlan(saved, state, project), tickets);
  assert.throws(() => checkExecutionPlan(saved, {}, project), /restructuring/);
  assert.throws(
    () => checkExecutionPlan({ ...saved, importedTicketIds: ids.toReversed() }, state, project),
    /restructuring/
  );
  const final = goalDraft(tickets.at(-1), true, project);
  assert.match(final.acceptance, /AC12: The complete product.*desktop and mobile/);
  assert.match(final.requirements, /Build a working app/);
});

test('only a selected roadmap feature gets an automatic foundation, including serial plans', () => {
  const plan = runFor([draft(undefined)]);
  assert.deepEqual(structureGoal(plan, project, 150).changes, []);
  const roadmap = { ...project, goalRoadmapFeature: true };
  const { tickets, changes } = structureGoal(plan, roadmap, 150);
  assert.deepEqual(changes, [{ original: 1, reason: 'roadmap' }]);
  assert.match(tickets[0].title, /Foundation/);
  assert.deepEqual(goalDependencies(tickets, ['a'], 1), ['a']);
  assert.deepEqual(tickets.at(-1), plan.result.tickets[0]);
  const ids = ['a', 'b'];
  const state = identifyChanges(changes, ids);
  const saved = { ...plan, ...state, importedTicketIds: ids };
  assert.throws(() => checkExecutionPlan(saved, state, project), /restructuring/);
  assert.deepEqual(checkExecutionPlan(saved, state, roadmap), tickets);
});

test('existing assignments, risk, invalid plans, long contracts and budget limits are respected', () => {
  const big = draft([], 9);
  const run = tickets => structureGoal(runFor(tickets), project, 150).changes;
  assert.deepEqual(run([{ ...big, riskFirst: 'Check feasibility' }]), []);
  assert.deepEqual(run([{ ...big, concurrent: { paths: ['search.js', 'search.test.js'] } }, draft([1])]), []);
  const parallel = {
    ...big,
    dependsOn: undefined,
    parallel: { task: 'Implement search', paths: ['search.js', 'search.test.js'] }
  };
  assert.deepEqual(run([parallel]), []);
  assert.deepEqual(run([{ ...big, requirements: 'x'.repeat(19850) }]), []);
  assert.deepEqual(run([{ ...big, acceptance: big.acceptance.replace('AC5', 'AC7') }]), []);
  assert.throws(() => run([big, draft([])]), /final ticket/);
  assert.deepEqual(structureGoal(runFor([big], 200000), project, 150).changes, []);
  assert.deepEqual(structureGoal({ ...runFor([big]), startedAt: '2020-01-01' }, project, 150).changes, []);
  const chain = n => Array.from({ length: n }, (_, i) => draft(i ? [i] : [], 9));
  assert.equal(run(chain(5)).length, 4);
  assert.equal(run(chain(63)).length, 1);
  assert.equal(run(chain(64)).length, 0);
});

test('a live join gate shares only identical eligible inputs and preserves existing later split IDs', () => {
  const plan = runFor([
    draft([]),
    draft([]),
    draft([1, 2]),
    draft([2, 1]),
    draft([2]),
    { ...draft([1, 2]), riskFirst: 'Inspect first' },
    draft([3, 4, 5, 6], 10)
  ]);
  const initial = structureGoal(plan, project, 150);
  const old = identifyChanges(initial.changes, ['a', 'b', 'c', 'd', 'e', 'f', 'slice', 'sink']);
  const { tickets, changes } = proposeSplit(plan, project, old.restructures, 3, 'recovery', 500, 2);
  assert.deepEqual(
    tickets.map(t => t.dependsOn),
    [[], [], [1, 2], [3], [3], [2], [1, 2], [4, 5, 6, 7], [8]]
  );
  const ids = ['a', 'b', 'gate', 'c', 'd', 'e', 'f', 'slice', 'sink'];
  const state = identifyChanges(changes, ids);
  assert.deepEqual(state.restructures, [
    { original: 3, reason: 'recovery', prepId: 'gate', integrationId: 'c' },
    ...old.restructures
  ]);
  assert.deepEqual(checkExecutionPlan({ ...plan, ...state, importedTicketIds: ids }, state, project), tickets);
  assert.equal(proposeSplit(plan, project, changes, 4, 'recovery', 500, 2), undefined);
  assert.equal(proposeSplit(plan, project, changes, 6, 'recovery', 500, 2), undefined);
  assert.equal(proposeSplit(plan, project, changes, 2, 'recovery', 500, 2), undefined);
  assert.equal(
    proposeSplit(plan, project, old.restructures, 3, 'recovery', plan.goal.maxTokens - 699999, 2),
    undefined
  );
  assert.deepEqual(plan.result.tickets[6].dependsOn, [3, 4, 5, 6]);
});

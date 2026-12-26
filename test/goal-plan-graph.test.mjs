import test from 'node:test';
import assert from 'node:assert/strict';
import { goalDraft, goalDependencies, goalTicketLimit } from '../lib/goal-plan.mjs';
import { buildPrompt, codexResultSchema, scopeSchema, validateResult } from '../lib/workers.mjs';

const project = { goalProject: true, goalRuntime: 'node', brief: 'Build a trip planner.' };
const ticket = {
  title: 'Routes',
  requirements: 'Compute routes with plan(trip).',
  acceptance: 'AC1: A day trip returns one route.',
  riskFirst: '',
  phases: ['Build']
};
const node = (dependsOn, extra) => ({ ...ticket, dependsOn, ...extra });
const reserved = { paths: ['src/routes.mjs', 'routes.test.mjs'] };
const plan = tickets => validateResult({ summary: 'Plan', tickets }, 'scope', project);
const prompt = (draft, dependencies, final = false) =>
  buildPrompt({
    type: 'execute',
    project: { ...project, goalWeb: true },
    ticket: { ...goalDraft(draft, final, project), dependencies, goalRunId: 'plan', goalFinal: final },
    phase: { name: 'Build' },
    history: [],
    allowEdits: true
  });

test('goal scope exposes nullable one-based dependencies and prioritises independent tickets', () => {
  const schema = codexResultSchema({ type: 'scope', goal: { maxTokens: 6000000 } });
  assert.equal(schema.properties.tickets.maxItems, 64);
  assert.equal(schema.properties.tickets.minItems, 1);
  const items = schema.properties.tickets.items;
  assert.ok(items.required.includes('dependsOn'));
  const [none, array] = items.properties.dependsOn.anyOf;
  assert.equal(none.type, 'null');
  assert.equal(array.type, 'array');
  assert.equal(array.items.type, 'integer');
  assert.equal(array.items.minimum, 1);
  assert.equal(array.maxItems, goalTicketLimit - 1);
  assert.equal(scopeSchema.properties.tickets.items.properties.dependsOn, undefined);
  assert.throws(() => validateResult({ summary: 'Plan', tickets: [node([])] }, 'scope'));
  const text = buildPrompt({ type: 'scope', project, brief: project.brief });
  assert.ok(text.includes(JSON.stringify(schema)));
  assert.match(text, /dependsOn=\[\]/);
  assert.match(text, /up to 16 independent/);
  assert.match(text, /Plan 1–64 runnable tickets/);
  assert.match(text, /separate files/);
});

test('an explicit plan supports independent roots, multiple forks, partial joins and a final join in plan order', () => {
  const drafts = [[], [], [1], [1], [1], [2, 1], [4, 2], [6, 5, 3, 7]].map(parents => node(parents));
  const before = structuredClone(drafts);
  const ids = drafts.map((_, i) => 't' + (i + 1));
  const expected = [[], [], ['t1'], ['t1'], ['t1'], ['t1', 't2'], ['t2', 't4'], ['t3', 't5', 't6', 't7']];
  plan(drafts);
  for (const [i, parents] of expected.entries()) {
    assert.deepEqual(goalDependencies(drafts, ids.slice(0, i), i), parents);
    assert.deepEqual(goalDependencies(drafts, ids, i), parents);
  }
  assert.deepEqual(drafts, before);
  const all = Array.from({ length: goalTicketLimit - 1 }, (_, i) => i + 1);
  const wide = [...all.map(() => node([])), node(all.toReversed())];
  plan(wide);
  assert.deepEqual(goalDependencies(wide, all, all.length), all);
  plan([node([])]);
});

test('reject mixed, cyclic, unreachable, duplicate, malformed and nested plans before scheduling', () => {
  const nested = { task: 'Compute distances.', paths: ['distance.mjs'] };
  for (const drafts of [
    [node([]), ticket],
    [node(null), node([1])],
    [node([]), node(null)],
    [node([1])],
    [node([2]), node([1])],
    [node([]), node([2])],
    [node([]), node([3])],
    [node([]), node([])],
    [node([]), node([1]), node([1])],
    [node([]), node([1, 1])],
    [node([], { parallel: nested })],
    [node([], { parallel: nested }), node([1])],
    [node([], { concurrent: reserved }), node([1], { concurrent: reserved }), node([2])]
  ])
    assert.throws(() => plan(drafts));
  for (const bad of [false, 1, '1', {}, [null], ['1'], [-1], [0], [1.1], [NaN], Array(1)])
    assert.throws(() => plan([node([]), node(bad)]));
});

test('normalized dependencies are bound to ticket requirements without changing legacy tickets', () => {
  const bound = dependsOn => goalDraft(node(dependsOn), false, project);
  assert.deepEqual(bound([3, 1]), bound([1, 3]));
  assert.notEqual(bound([1]).requirements, bound([2]).requirements);
  assert.notEqual(bound([]).requirements, bound(null).requirements);
  assert.equal(bound([]).goalGraph, true);
  assert.deepEqual(bound(null), goalDraft(ticket, false, project));
  assert.deepEqual(goalDependencies([ticket, node(null)], ['first'], 1), ['first']);
});

test('new-file scope is optional on individual graph nodes and ends at their own ticket', () => {
  const isolated = node([1], { concurrent: reserved });
  const join = node([3, 2]);
  const drafts = [node([]), isolated, node([1]), join];
  plan(drafts);
  const edit = prompt(isolated, ['base']);
  assert.match(edit, /On repairs, edit only these same files/);
  assert.ok(edit.includes(JSON.stringify(reserved.paths)));
  const branch = prompt(node([1]), ['base']);
  assert.match(branch, /inherited files/);
  assert.doesNotMatch(branch, /On repairs, edit only|Include a root peyton.browser/);
  const delivery = prompt(join, ['a', 'b'], true);
  assert.match(delivery, /full suite/);
  assert.match(delivery, /Deliver the final product with README.md/);
  assert.doesNotMatch(delivery, /On repairs, edit only/);
});

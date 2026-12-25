import test from 'node:test';
import assert from 'node:assert/strict';
import { goalDraft, goalDependencies } from '../lib/goal-plan.mjs';
import { buildPrompt, codexResultSchema, scopeSchema, validateResult } from '../lib/workers.mjs';

const project = { goalProject: true, goalRuntime: 'node', brief: 'Build a basket.' };
const ordinary = {
  title: 'Basket',
  requirements: 'Display the result at the basket entry point.',
  acceptance: 'AC1: A basket displays its total.',
  phases: ['Build'],
  riskFirst: ''
};
const component = (name, paths = ['src/' + name + '.mjs', name + '.test.mjs']) => ({
  ...ordinary,
  title: name,
  requirements: 'Export ' + name + '(cents) returning the sum of integer cents.',
  acceptance: 'AC1: ' + name + '([1, 2]) returns 3.',
  concurrent: { paths },
  parallel: null
});
const first = component('subtotal');
const second = component('tax');
const integrate = { ...ordinary, concurrent: null, parallel: null };
const validate = (tickets, product = project) => validateResult({ summary: 'Plan', tickets }, 'scope', product);
const execute = ticket =>
  buildPrompt({
    type: 'execute',
    project: { ...project, goalWeb: true },
    allowEdits: true,
    ticket: { ...ticket, goalRunId: 'plan', condition: 'review_changes' },
    phase: { name: 'Build' },
    history: []
  });

test('only goal planning receives the nullable concurrent file assignment and pairing instructions', () => {
  const schema = codexResultSchema({ type: 'scope', goal: { maxTokens: 3000000 } });
  const items = schema.properties.tickets.items;
  assert.ok(items.required.includes('concurrent'));
  const [none, assignment] = items.properties.concurrent.anyOf;
  assert.equal(none.type, 'null');
  assert.equal(assignment.additionalProperties, false);
  assert.deepEqual(assignment.required, ['paths']);
  const paths = assignment.properties.paths;
  assert.deepEqual([paths.minItems, paths.maxItems, paths.items.maxLength], [2, 3, 200]);
  const prompt = buildPrompt({ type: 'scope', project, brief: project.brief });
  assert.ok(prompt.includes(JSON.stringify(schema)));
  assert.match(prompt, /exactly two adjacent tickets/);
  assert.match(prompt, /exact API contract/);
  assert.match(prompt, /integration ticket with concurrent=null/);
  assert.match(prompt, /never decrease the passing test count/);
  assert.equal(scopeSchema.properties.tickets.items.properties.concurrent, undefined);
  assert.throws(() => validate([first, second, integrate], null), /invalid proposed tickets/);
});

test('adjacent tickets fork from the same parent and both feed integration, with or without a prior ticket', () => {
  const drafts = [first, second, integrate, ordinary, component('credit'), component('discount'), integrate, ordinary];
  const before = structuredClone(drafts);
  validate(drafts);
  const ids = drafts.map((_, i) => 't' + i);
  const expected = [[], [], ['t0', 't1'], ['t2'], ['t3'], ['t3'], ['t4', 't5'], ['t6']];
  for (const [i, parents] of expected.entries()) {
    assert.deepEqual(goalDependencies(drafts, ids.slice(0, i), i), parents);
    assert.deepEqual(goalDependencies(drafts, ids, i), parents);
  }
  assert.deepEqual(drafts, before);
  assert.throws(() => goalDependencies(drafts, ['t0'], 2));
  assert.deepEqual(goalDraft(ordinary, true, project), goalDraft(integrate, true, project));
});

test('planning rejects single, overlapping or trailing assignments and nested module work', () => {
  for (const drafts of [
    [first],
    [first, ordinary],
    [ordinary, second, integrate],
    [first, second],
    [first, second, component('extra'), integrate],
    [first, ordinary, second, integrate],
    [{ ...first, riskFirst: 'Probe storage.' }, second, integrate],
    [{ ...first, parallel: { task: 'Extra', paths: ['extra.mjs'] } }, second, integrate],
    [first, component('alias', ['src/Subtotal.mjs', 'alias.test.mjs']), integrate],
    [first, component('alias', ['SRC/out.mjs', 'alias.test.mjs']), integrate],
    [first, second, { ...integrate, parallel: { task: 'Reuse', paths: ['src/tax.mjs'] } }],
    [first, second, integrate, first, component('extra'), integrate]
  ])
    assert.throws(() => validate(drafts));
});

test('each assignment needs safe new production files and a test suited to the project runner', () => {
  for (const concurrent of [
    false,
    [],
    {},
    { paths: [] },
    { paths: first.concurrent.paths, extra: true },
    { paths: ['x.js'] },
    { paths: ['x.js', 'y.js'] },
    { paths: ['a.test.js', 'b.test.js'] },
    { paths: ['x.js', 'test_x.py'] },
    { paths: ['../x.js', 'a.test.js'] },
    { paths: ['package.json', 'a.test.js'] },
    { paths: ['dist/x.js', 'a.test.js'] },
    { paths: ['x.js', 'a.test.js', 'b.js', 'c.js'] }
  ])
    assert.throws(() => validate([{ ...first, concurrent }, second, integrate]));
  const python = { ...project, goalRuntime: 'python' };
  const drafts = [component('a', ['a.py', 'test_a.py']), component('b', ['b.py', 'test_b.py']), integrate];
  validate(drafts, python);
  assert.throws(() => validate([first, second, integrate], python));
  validate([first, component('addon', ['web/addon.js', 'web/addon.css', 'test/addon.js']), integrate]);
});

test('ticket ownership persists for repairs and review, then ends before combined integration work', () => {
  const draft = goalDraft(first, false, project);
  assert.deepEqual(draft.concurrent, first.concurrent);
  assert.notEqual(draft.concurrent.paths, first.concurrent.paths);
  for (const path of first.concurrent.paths) assert.ok(draft.requirements.includes(path));
  assert.match(draft.requirements, /every attempt and repair of this ticket only/);
  assert.match(draft.requirements, /Review this ticket on its own implementation/);
  const independent = execute({ ...draft, dependencies: ['parent'] });
  assert.match(independent, /On repairs, edit only these same files/);
  assert.match(independent, /Do not touch shared files, README.md, package.json/);
  assert.doesNotMatch(
    independent,
    /During repair you own the full solution|Deliver the final product|Include a root peyton.browser/
  );
  const integration = execute({
    ...goalDraft(integrate, true, project),
    dependencies: ['left', 'right'],
    goalFinal: true
  });
  assert.match(integration, /You own both implementations, shared files and application wiring/);
  assert.match(integration, /full suite including both inherited test sets/);
  assert.match(integration, /Deliver the final product with README.md/);
  assert.doesNotMatch(integration, /On repairs, edit only/);
});

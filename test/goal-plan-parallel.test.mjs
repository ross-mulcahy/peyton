import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrompt,
  codexResultSchema,
  executionSchema,
  runCodex,
  scopeSchema,
  validateResult
} from '../lib/workers.mjs';
import { goalDraft } from '../lib/goal-plan.mjs';

const project = { goalProject: true, brief: 'Calculate basket totals.' };
const parallel = {
  paths: ['src/total.mjs', 'total.test.mjs'],
  task: 'Export total(cents) returning the sum of an array of whole cents. Reject negatives with RangeError. Test total([2,3]) === 5.'
};
const ticket = {
  title: 'Totals',
  requirements: 'Call total(cents) from the basket.',
  acceptance: 'AC1: The basket displays the total in cents.',
  phases: ['Build'],
  riskFirst: ''
};
const plan = (...tickets) => validateResult({ summary: 'Plan', tickets }, 'scope', project);

test('only delegated planning advertises the required nullable parallel assignment', () => {
  const prompt = buildPrompt({ type: 'scope', project, brief: project.brief });
  const schema = codexResultSchema({ type: 'scope', goal: { maxTokens: 100000 } });
  assert.ok(prompt.includes(JSON.stringify(schema)));
  assert.match(prompt, /module developer receives the task and ticket requirements, has no tools/);
  assert.match(prompt, /32,000 UTF-8 bytes/);
  const items = schema.properties.tickets.items;
  assert.ok(items.required.includes('parallel'));
  const [none, assignment] = items.properties.parallel.anyOf;
  assert.equal(none.type, 'null');
  assert.equal(assignment.additionalProperties, false);
  assert.deepEqual(assignment.required, ['paths', 'task']);
  assert.equal(assignment.properties.paths.maxItems, 3);
  assert.equal(assignment.properties.task.maxLength, 4000);
  assert.equal(codexResultSchema({ type: 'scope' }), scopeSchema);
  assert.ok(!scopeSchema.properties.tickets.items.required.includes('parallel'));
  const ordinary = buildPrompt({ type: 'scope', project: {}, brief: 'Ordinary plan' });
  assert.ok(ordinary.includes(JSON.stringify(scopeSchema)));
  assert.doesNotMatch(ordinary, /parallel\.task/);
  assert.throws(
    () => validateResult({ summary: 'Plan', tickets: [{ ...ticket, parallel }] }, 'scope'),
    /invalid proposed tickets/
  );
});

test('the shared contract survives serial fallback without leaking module-only instructions into repairs', () => {
  const assignment = { ...parallel, task: 'Implement only these two new files with no shared edits. ' + parallel.task };
  const input = { ...ticket, parallel: assignment };
  const before = structuredClone(input);
  const saved = plan(input);
  const result = goalDraft(saved.tickets[0], true, project);
  for (const field of [ticket.requirements, ...parallel.paths, project.brief])
    assert.ok(result.requirements.includes(field));
  assert.equal(Object.hasOwn(result, 'parallel'), false);
  assert.deepEqual(input, before);
  assert.deepEqual(saved.tickets[0].parallel, assignment);
  assert.doesNotMatch(result.requirements, /no shared edits/);
  assert.notEqual(result.requirements, goalDraft({ ...ticket, parallel }, true, project).requirements);
  const repair = buildPrompt({
    type: 'execute',
    project,
    allowEdits: true,
    ticket: { ...result, goalRunId: 'plan', condition: 'review_changes' },
    phase: { name: 'Build' },
    history: []
  });
  assert.doesNotMatch(repair, /no shared edits/);
  assert.match(repair, /During repair you own the full solution/);
  const legacy = goalDraft(plan(ticket).tickets[0], true, project);
  const serial = goalDraft(plan({ ...ticket, parallel: null }).tickets[0], true, project);
  assert.deepEqual(serial, legacy);
  assert.equal(serial.requirements, ticket.requirements + '\nFull customer goal (verbatim)\n' + project.brief);
});

test('reject invalid module assignments before queueing or reserving any path twice', () => {
  for (const bad of [
    false,
    '',
    [],
    {},
    { ...parallel, task: '  ' },
    { ...parallel, task: 'x'.repeat(4001) },
    { ...parallel, paths: [] },
    { ...parallel, paths: ['../outside.js'] },
    { ...parallel, paths: ['.cache/x.js'] },
    { ...parallel, paths: ['dist/total.js'] },
    { ...parallel, paths: ['README.md'] },
    { ...parallel, paths: ['x.js', 'X.js'] },
    { ...parallel, paths: ['a.js', 'b.js', 'c.py', 'd.css'] },
    { ...parallel, allowEdits: true }
  ])
    assert.throws(() => plan({ ...ticket, parallel: bad }));
  assert.throws(() => plan({ ...ticket, parallel, riskFirst: 'Probe support' }), /riskFirst/);
  assert.throws(() => plan({ ...ticket, parallel, requirements: 'x'.repeat(19970) }), /Shorten/);
  assert.throws(
    () => plan({ ...ticket, parallel }, { ...ticket, parallel: { ...parallel, paths: ['src/TOTAL.mjs'] } }),
    /unique/
  );
});

test('only the tool-free, read-only module run receives the files response contract', async () => {
  const run = { type: 'execute', parallelModule: true, benchmarkTextOnly: true, allowEdits: false };
  const schema = codexResultSchema(run);
  assert.deepEqual(schema.required, ['files']);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.files.maxItems, 3);
  const file = schema.properties.files.items;
  assert.deepEqual(file.required, ['path', 'content']);
  assert.equal(file.additionalProperties, false);
  assert.equal(file.properties.content.maxLength, 32000);
  assert.equal(codexResultSchema({ ...run, parallelModule: false }), executionSchema);
  assert.equal(codexResultSchema({ ...run, parallelModule: 'true' }), executionSchema);
  for (const input of [
    { run: { ...run, allowEdits: true } },
    { run: { ...run, benchmarkTextOnly: false } },
    { run: { ...run, type: 'review' } },
    { run, credentials: {} },
    { run, images: ['not-allowed.png'] }
  ]) {
    await assert.rejects(runCodex(input), /tool-free, read-only/);
  }
});

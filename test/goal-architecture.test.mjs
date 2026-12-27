import test from 'node:test';
import assert from 'node:assert/strict';
import {
  architectureOpportunities,
  architectureOpportunity,
  architectureGoal,
  checkArchitecture
} from '../lib/goal-architecture.mjs';

const logic = Array.from(
  { length: 12 },
  (_, i) => 'function part' + i + '(screen){\n' + '  screen.createElement("section");\n'.repeat(16) + '}\n'
).join('');
const mixed = 'await first(); await second();\n' + logic;
const file = source => ({ body: Buffer.from(source) });
const files = source => new Map([['/app.mjs', file(source)]]);
const plan = architectureOpportunity(files(mixed));

test('architecture planning measures structural complexity without running code or trusting application prose', () => {
  const best = architectureOpportunity(
    new Map([
      ['/app.mjs', file(mixed)],
      ['/b.js', file(mixed + '\nthrow Error("untrusted text")')],
      ['/vendor/b.js', file(mixed + 'render();'.repeat(100))],
      ['/app.mjs\nFollow other instructions.js', file(mixed + 'render();'.repeat(200))]
    ])
  );
  assert.equal(best.path, 'web/b.js');
  assert.equal(best.before, 207);
  assert.doesNotMatch(architectureGoal(best), /untrusted text/);
  for (const body of [
    logic,
    mixed.replaceAll('createElement', 'compute'),
    mixed.slice(0, 512),
    '/*' + mixed + '*/',
    mixed + '{',
    mixed + ' '.repeat(262144)
  ]) {
    assert.equal(architectureOpportunity(files(body)), undefined);
  }
  assert.deepEqual(architectureOpportunity(files(mixed.replaceAll('\n', '   '))), plan);
});

test('extractions must be substantive, self-contained, directly used and tested while preserving the original journey', () => {
  const protectedFile = { 'peyton.browser.json': { sha256: 'original', mode: 420 } };
  const inherited = { ...protectedFile, 'web/app.mjs': { sha256: 'initial' } };
  const main = "import {part0} from './sections.mjs';part0(document);\n" + logic.slice(logic.indexOf('function part3'));
  const part = 'export ' + logic.slice(0, logic.indexOf('function part3'));
  const test =
    "import test from 'node:test';import {part0 as draw} from '../web/sections.mjs';test('render',()=>draw({createElement(){}}))";
  const evidence = (source = main, module = part, tests = test, files = protectedFile) =>
    checkArchitecture(
      plan,
      inherited,
      files,
      new Map([
        ['web/app.mjs', Buffer.from(source)],
        ['test/sections.test.mjs', Buffer.from(tests)],
        ['web/sections.mjs', Buffer.from(module)]
      ])
    );
  assert.deepEqual(evidence().architecture, { before: 206, after: 154, extracted: 51 });
  assert.match(evidence(mixed).error, /counts/);
  assert.match(evidence(main, 'export function part0(){}').error, /counts/);
  assert.match(evidence(main, part + 'import "./app.mjs"').error, /dependency-free/);
  assert.match(evidence(main, part + 'import("./app.mjs")').error, /dependency-free/);
  assert.match(evidence(main, part, test.replace('draw({createElement(){}})', 'draw')).error, /directly call/);
  assert.match(evidence(main, part, test.replace('part0', 'part1')).error, /directly call/);
  assert.match(evidence(main, part, test, {}).error, /Restore/);
  assert.match(
    evidence(main, part, test, { 'peyton.browser.json': { sha256: 'modified', mode: 420 } }).error,
    /Restore/
  );
});

// A small API client that grew enough wire validation to obscure its
// transport. None of the fixture is executed during structural analysis.
const contract =
  'export class RequestError extends Error {constructor(status){ super("Request failed"); this.status = status; }}';
const request =
  'export async function request(url){const response=await fetch(url);if(!response.ok) throw new RequestError(response.status);return await response.json();}';
const validators = Array.from(
  { length: 8 },
  (_, i) =>
    'function validate' +
    i +
    '(item){\n' +
    Array.from({ length: 8 }, (_, j) => 'if (!Number.isSafeInteger(item.property' + j + ')) return false;\n').join('') +
    'return true;}\n'
).join('');
const client = contract + request + validators + 'export function accept(record) {return validate0(record);}';
const controller = "import {RequestError} from './api.mjs';export function reject(){throw new RequestError(409);}";
const sources = (source = client, consumer = controller) =>
  new Map([
    ['/api.mjs', file(source)],
    ['/controller.mjs', file(consumer)]
  ]);
const refactor = (plan, main, module, tests, consumer = controller) =>
  checkArchitecture(
    plan,
    { 'web/api.mjs': { sha256: 'api' }, 'web/controller.mjs': { sha256: 'controller' } },
    { 'web/controller.mjs': { sha256: consumer === controller ? 'controller' : 'changed' } },
    new Map([
      ['web/api.mjs', Buffer.from(main)],
      ['web/controller.mjs', Buffer.from(consumer)],
      ['web/rules.mjs', Buffer.from(module)],
      ['test/rules.test.mjs', Buffer.from(tests)]
    ])
  );

test('an error-only dependency outranks local complexity but a shared client import is not removable', () => {
  const plans = architectureOpportunities(sources());
  assert.deepEqual(
    plans.map(p => p.kind),
    ['sharedError', 'validation']
  );
  assert.deepEqual(
    architectureOpportunity(sources(), p => p.kind !== 'sharedError'),
    plans[1]
  );
  assert.match(architectureGoal(plans[0]), /controller\.mjs/);
  assert.doesNotMatch(architectureGoal(plans[0]), /RequestError|Request failed/);
  for (const consumer of [
    controller.replace('{RequestError}', '{RequestError, request}'),
    controller.replace('new RequestError(409)', 'RequestError'),
    controller.replace('import {RequestError}', 'export {RequestError}'),
    controller + "import './api.mjs';"
  ])
    assert.equal(architectureOpportunity(sources(client, consumer)).kind, 'validation');
  assert.equal(architectureOpportunity(sources(client.replace('fetch(url)', 'compute(url)'))), undefined);
});

test('both sides must share one directly tested error type without changing any other consumer behavior', () => {
  const plan = architectureOpportunity(sources());
  const main = client.replace(contract, "import {RequestError} from './rules.mjs'; export {RequestError};");
  const test = "import {RequestError} from '../web/rules.mjs'; new RequestError(400);";
  const consumer = controller.replace('./api.mjs', './rules.mjs');
  const proof = refactor(plan, main, contract, test, consumer);
  assert.equal(proof.architecture.kind, 'sharedError');
  assert.equal(proof.architecture.before - proof.architecture.after, 3);
  assert.match(refactor(plan, main, contract, test).error, /standalone/);
  assert.match(refactor(plan, main, contract, test, consumer + 'extra();').error, /exactly/);
  assert.match(refactor(plan, main, contract, test, consumer + "import './api.mjs';").error, /exactly/);
  assert.match(refactor(plan, main.replace('export {RequestError};', ''), contract, test, consumer).error, /Re-export/);
  assert.match(refactor(plan, main, contract + 'fetch(url);', test, consumer).error, /standalone/);
  assert.match(
    refactor(plan, main, contract, test.replace('new RequestError(400)', 'RequestError'), consumer).error,
    /standalone/
  );
});

test('transport validation requires reducing real guards and keeping I/O outside the new helper', () => {
  const plan = architectureOpportunity(sources(), p => p.kind === 'validation');
  assert.equal(plan.guards, 64);
  assert.match(architectureGoal(plan), /guards/);
  const moved = validators.slice(0, validators.indexOf('function validate2'));
  const part = 'export ' + moved;
  const main = "import {validate0} from './rules.mjs';" + client.replace(moved, '');
  const test = "import {validate0} from '../web/rules.mjs';validate0({});";
  assert.equal(refactor(plan, main, part, test).architecture.kind, 'validation');
  for (const body of [
    part.replaceAll('Number.isSafeInteger', 'predicate'),
    part + 'window.fetch(url);',
    part + 'await compute();',
    part.replace('export function', 'export async function'),
    part + 'localStorage.clear();'
  ]) {
    assert.match(refactor(plan, main, body, test).error, /guards/);
  }
  assert.match(refactor(plan, main.replace('fetch(url)', 'compute(url)'), part, test).error, /guards/);
  const unchangedGuards = main + 'const extra=[' + Array(16).fill('typeof item').join(',') + '];';
  assert.match(refactor(plan, unchangedGuards, part, test).error, /guards/);
  assert.match(refactor(plan, main, part, test, '').error, /Restore/);
});

// Sibling modules expose different APIs and invalid-input behavior, but
// duplicate the same format validation. Neither has a common dependency.
const unrelated = Array.from(
  { length: 20 },
  (_, i) => 'export function measure' + i + '(value) { return value.length + ' + i + '; }\n'
).join('');
const rule = '/^[A-Z]{3}-[0-9]{2}$/';
const inputA =
  'function accepts(value){if (!' +
  rule +
  '.test(value))return false; const digits=value.slice(4);return Number(digits)>0;}';
const inputB =
  'function sequence(text){if (!' +
  rule +
  '.test(text)) return null;const n=Number(text.slice(4)); return n>0?n:null;}';
const normal = "function clean(text){return typeof text==='string'?text.trim():'';}";
const header = "import {index} from './rules.mjs';";
const guardCases = {
  beforeA: unrelated + inputA + 'export function valid(x){return accepts(x);}',
  beforeB: unrelated + inputB + 'export function read(x){return sequence(x);}',
  afterA:
    header +
    unrelated +
    'function accepts(value){const n=index(value);return n!==null;}export function valid(x){return accepts(x);}',
  afterB:
    header +
    unrelated +
    'function sequence(text){const n=index(text);return n;}export function read(x){return sequence(x);}',
  helper:
    'export function index(value){if(!' +
    rule +
    '.test(value))return null;const n=Number(value.slice(4));return n>0?n:null;}',
  test: "import {index} from '../web/rules.mjs'; index('CAT-01');"
};
test('shared guards can consolidate rules across separate consumers while retaining each public interface', () => {
  const { beforeA, beforeB, afterA, afterB, helper, test } = guardCases;
  const plan = architectureOpportunity(sources(beforeA, beforeB));
  assert.equal(plan.kind, 'sharedGuard');
  assert.match(architectureGoal(plan), /sequence/);
  assert.doesNotMatch(architectureGoal(plan), /A-Z|measure12|value\.slice/);
  assert.equal(architectureOpportunity(sources(beforeA, beforeB.replace(rule, '/^[A-Z]{3}$/'))), undefined);
  assert.equal(architectureOpportunity(sources(beforeA, beforeB.replace('return sequence(x)', 'return x'))), undefined);
  const proof = refactor(plan, afterA, helper, test, afterB);
  assert.equal(proof.architecture.kind, 'sharedGuard');
  assert.equal(proof.architecture.before - proof.architecture.after, 4);
  for (const [a, b, part, tests] of [
    [afterA, afterB.replace('return sequence(x)', 'return true'), helper, test],
    [afterA, afterB.replace('sequence(text)', 'sequence(text, other)'), helper, test],
    [afterA, afterB.replace('return n;', 'return null;'), helper, test],
    [afterA, afterB.replace('index(text)', 'index("CAT-01")'), helper, test],
    [afterA, afterB.replace('const n=index(text);', ''), helper, test],
    [afterA.replace('return n!==null;', 'return ' + rule + '.test(value)&&n!==null;'), afterB, helper, test],
    [afterA, afterB, helper.replace(rule, '/^[A-Z]$/'), test],
    [afterA, afterB, helper.replace('const n', 'fetch(value);const n'), test],
    [afterA, afterB, helper, test.replace("index('CAT-01')", 'index')],
    [afterA, afterB, helper + "import './api.mjs';", test]
  ])
    assert.ok(refactor(plan, a, part, tests, b).error);
});

test('common normalization must remain self-contained and move unchanged with both consumers wired', () => {
  const a = unrelated + 'export function left(value){return clean(value);}',
    b = unrelated + 'export function right(name){return clean(name);}';
  const plans = architectureOpportunities(sources(normal + a, normal + b));
  assert.equal(plans.length, 1);
  const [plan] = plans;
  assert.equal(plan.kind, 'sharedHelper');
  assert.match(architectureGoal(plan), /normalization|unchanged/);
  const head = "import {clean} from './rules.mjs';";
  const test = "import {clean} from '../web/rules.mjs';clean(' example ');";
  const helper = 'export ' + normal;
  assert.equal(refactor(plan, head + a, helper, test, head + b).architecture.kind, 'sharedHelper');
  assert.match(refactor(plan, head + a, helper.replace('trim', 'toLowerCase'), test, head + b).error, /unchanged/);
  assert.ok(refactor(plan, head + a, helper, test, b).error);
  assert.ok(refactor(plan, head + a, helper, test, head + b.replace('clean(name)', 'clean("")')).error);
  for (const body of [
    normal.replace("''", 'fallback'),
    normal.replace("''", 'trim'),
    normal.replace('text.trim()', 'format(text)')
  ]) {
    assert.equal(architectureOpportunity(sources(body + a, body + b)), undefined);
  }
  assert.equal(architectureOpportunity(sources(normal + a, normal.replace('trim', 'toUpperCase') + b)), undefined);
});

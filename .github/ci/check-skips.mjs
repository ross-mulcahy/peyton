import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { parse } from 'acorn';

const missingPostgres = 'Add PostgreSQL binaries to PATH to run the disposable cluster.';
// Match the exact test, location and reason. A missing browser never qualifies.
const exceptions = [
  [
    'test/proxmox.test.mjs',
    'Debian guest runs real offline Python and Node checks without workspace writes or host data',
    true
  ],
  ['test/proxmox.test.mjs', 'Linux rejects a current writer but recovers a reused PID from a previous boot', true],
  [
    'test/hosted-postgres.test.mjs',
    'real PostgreSQL migration, race-safe revisions, rollback, portable backup, restart and fail-closed routing',
    missingPostgres
  ],
  [
    'test/proxmox-site-backup.test.mjs',
    'a live PostgreSQL site exports a verified portable copy and an outage preserves it',
    missingPostgres
  ]
];

// Only follow recognisable setup, not arbitrary calls (which could be checks).
function setup(expression, helpers) {
  const awaited = expression?.type === 'AwaitExpression';
  const call = awaited ? expression.argument : expression;
  const callee = call?.callee;
  const name = callee?.property?.name ?? callee?.name;
  // Inspect one level of local helpers, independently of their names.
  // Don't recurse through a call graph or mistake helpers with checks for setup.
  const body = helpers?.get(call);
  if (body) return body.type === 'BlockStatement' ? prefix(body) === 'setup' : setup(body);
  if (
    name === 'diagnostic' ||
    (callee?.object?.name === 'console' && ['log', 'info', 'warn', 'error', 'debug'].includes(name))
  )
    return true;
  if (awaited && (!callee || callee.name === 'Promise')) return true;
  if (callee?.object?.name === 'Promise' && name === 'resolve')
    return !call.arguments.some(argument => argument.type === 'CallExpression');
  return /^(?:setup|setUp|prepare|init|initialize|create|open|start|load|wait|fetch|fixture)(?:[A-Z]|$)/.test(name);
}

// Node does not report which branch ran. Check each potential path through
// the callback prefix. A branch that only does setup can reach the next guard.
function alternatives(paths) {
  if (paths.includes('guard')) return 'guard';
  return paths.includes('setup') ? 'setup' : 'work';
}

function prefix(statement, helpers) {
  if (
    !statement ||
    statement.directive ||
    ['EmptyStatement', 'VariableDeclaration', 'FunctionDeclaration'].includes(statement.type)
  )
    return 'setup';
  const check = child => prefix(child, helpers);
  if (statement.type === 'BlockStatement' || statement.type === 'SwitchCase') {
    for (const child of statement.body ?? statement.consequent) {
      if (child.type === 'BreakStatement') return 'setup';
      const result = check(child);
      if (result !== 'setup') return result;
    }
    return 'setup';
  }
  if (statement.type === 'IfStatement') return alternatives([check(statement.consequent), check(statement.alternate)]);
  if (statement.type === 'SwitchStatement') {
    const paths = statement.cases.filter(c => c.consequent.length).map(check);
    if (!statement.cases.some(c => !c.test) || !statement.cases.at(-1)?.consequent.length) paths.push('setup');
    return alternatives(paths);
  }
  if (statement.type === 'TryStatement') {
    const paths = [check(statement.block)];
    if (statement.handler) paths.push(check(statement.handler.body));
    const outcome = alternatives(paths);
    return outcome === 'setup' ? check(statement.finalizer) : outcome;
  }
  if (statement.type === 'ReturnStatement' && !statement.argument) return 'guard';
  return setup(statement.expression, helpers) ? 'setup' : 'work';
}

// Destructuring and parameters can hide outer callbacks. Only resolve
// simple identifiers whose function definition is in this file.
function bind(bindings, pattern, value = null) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') bindings.set(pattern.name, value);
  if (pattern.type === 'AssignmentPattern') bind(bindings, pattern.left);
  if (pattern.type === 'RestElement') bind(bindings, pattern.argument);
  if (pattern.type === 'ArrayPattern') for (const element of pattern.elements) bind(bindings, element);
  if (pattern.type === 'ObjectPattern')
    for (const property of pattern.properties) bind(bindings, property.value ?? property);
}

// Index actual call sites once per file. Carry simple named callbacks into
// nested suites without confusing shadowed names with the outer callback.
function guardedCalls(file) {
  const tree = parse(readFileSync(file, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const candidates = [];
  const helpers = new WeakMap();
  function visit(node, bindings) {
    if (node.params || node.type === 'CatchClause') {
      bindings = new Map(bindings);
      bind(bindings, node.id);
      for (const param of node.params ?? [node.param]) bind(bindings, param);
    }
    const block = node.type === 'Program' || node.type === 'BlockStatement';
    const loop = node.type.startsWith('For') && (node.init ?? node.left);
    if (block || loop) {
      bindings = new Map(bindings);
      for (const declaration of block ? node.body : [loop]) {
        if (declaration.type === 'FunctionDeclaration') bind(bindings, declaration.id, declaration);
        if (declaration.type === 'VariableDeclaration')
          for (const { id, init } of declaration.declarations)
            bind(bindings, id, declaration.kind === 'const' ? init : null);
      }
    }
    if (node.type === 'CallExpression') {
      const target = node.callee.type === 'Identifier' && bindings.get(node.callee.name);
      if (target?.body) helpers.set(node, target.body);
      const arg = node.arguments.at(-1);
      const callback = arg?.type === 'Identifier' ? bindings.get(arg.name) : arg;
      if (callback?.body?.type === 'BlockStatement') candidates.push([node.callee, callback.body]);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child, bindings);
      } else if (value?.type) visit(value, bindings);
    }
  }
  visit(tree);
  const locations = new Set();
  for (const [callee, body] of candidates) {
    if (prefix(body, helpers) !== 'guard') continue;
    const { line, column } = (callee.property ?? callee).loc.start;
    locations.add(line + ':' + (column + 1));
  }
  return locations;
}

function silentGuard({ file, line, column, details }, sources) {
  if (details?.type !== 'test' || !file?.endsWith('.mjs') || !line || !column) return false;
  if (!sources.has(file)) sources.set(file, guardedCalls(file));
  return sources.get(file).has(line + ':' + column);
}

export default async function* checkSkips(events) {
  const remaining = [...exceptions];
  const sources = new Map();
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const file = relative(process.cwd(), data.file ?? '');
    let issue;
    if (data.todo !== undefined) issue = 'Unexpected TODO test';
    else if (data.skip !== undefined) {
      const index = remaining.findIndex(
        ([path, name, reason]) => path === file && name === data.name && reason === data.skip && data.nesting === 0
      );
      if (index >= 0) remaining.splice(index, 1);
      else issue = 'Unexpected skipped test';
    } else if (type === 'test:pass' && silentGuard(data, sources)) issue = 'Silent early return guard';
    if (!issue) continue;
    process.exitCode = 1;
    yield issue + ' in ' + file + ' — ' + data.name + '\n';
  }
}

import { createHash } from 'node:crypto';

// Keep a syntax fingerprint rather than saving code. Ignore comments, quote
// style and offsets. Acorn may produce BigInt literals or very deep trees.
function fingerprint(node) {
  try {
    const syntax = JSON.stringify(node, function (key, value) {
      if (key === 'start' || key === 'end' || (key === 'raw' && this.type === 'Literal')) return;
      return typeof value === 'bigint' ? String(value) : value;
    });
    return createHash('sha256').update(syntax).digest('hex');
  } catch {
    return null;
  }
}

function* nodes(root) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    yield node;
    for (const entry of Object.values(node)) {
      if (Array.isArray(entry)) {
        for (const child of entry) if (child?.type) stack.push(child);
      } else if (entry?.type) stack.push(entry);
    }
  }
}

const identifier = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;
const methods = new Set(['trim', 'toLowerCase', 'toUpperCase', 'startsWith', 'endsWith', 'includes', 'slice', 'test']);

// Restrict identical-function extraction to self-contained value transforms.
// Equal text that closes over different module bindings can behave differently.
function standalone(fn) {
  const body = fn.body.body;
  if (fn.params.length !== 1 || body.length !== 1 || body[0].type !== 'ReturnStatement' || !body[0].argument)
    return false;
  let transform = false;
  const properties = new Set();
  for (const node of nodes(body[0].argument)) {
    if (node.type === 'CallExpression') {
      if (node.callee.type !== 'MemberExpression' || node.callee.computed || !methods.has(node.callee.property.name))
        return false;
      transform = true;
    } else if (node.type === 'MemberExpression') {
      if (node.computed || !methods.has(node.property.name)) return false;
      properties.add(node.property);
    } else if (node.type === 'Identifier') {
      if (node.name !== fn.params[0].name && !properties.has(node)) return false;
    } else if (
      ![
        'Literal',
        'UnaryExpression',
        'BinaryExpression',
        'ConditionalExpression',
        'LogicalExpression',
        'ChainExpression'
      ].includes(node.type)
    )
      return false;
  }
  return transform;
}

function pattern(node, input) {
  if (
    node.type !== 'CallExpression' ||
    node.callee.computed ||
    node.callee.property?.name !== 'test' ||
    node.arguments.length !== 1 ||
    node.arguments[0].name !== input
  )
    return;
  const regex = node.callee.object?.regex;
  if (
    !regex ||
    regex.pattern.length < 8 ||
    !regex.pattern.startsWith('^') ||
    !regex.pattern.endsWith('$') ||
    /[gy]/.test(regex.flags)
  )
    return;
  return fingerprint(regex);
}

function guard(fn) {
  const first = fn.body.body[0];
  if (
    first?.type !== 'IfStatement' ||
    fn.body.body.length < 3 ||
    !['ReturnStatement', 'ThrowStatement'].includes(first.consequent.type)
  )
    return;
  for (const node of nodes(first.test)) {
    const key = pattern(node, fn.params[0].name);
    if (key) return key;
  }
}

// Only private top-level declarations called by their own module. Do not
// derive tasks from two textual matches in comments, bundles or nested scopes.
function* helpers(source) {
  const { tree, calls } = source.metrics;
  for (const fn of tree.body.slice(0, 128)) {
    if (
      fn.type !== 'FunctionDeclaration' ||
      fn.async ||
      fn.generator ||
      !fn.params.length ||
      !fn.params.every(p => p.type === 'Identifier') ||
      !identifier.test(fn.id.name) ||
      !calls.has(fn.id.name)
    )
      continue;
    const key = guard(fn);
    if (key) yield { kind: 'sharedGuard', key, fn };
    else if (standalone(fn)) yield { kind: 'sharedHelper', key: fingerprint(fn), fn };
  }
}

// Ignore only the added import and the targeted implementation. In guard
// mode both original signatures, all exports and every sibling stay intact.
function boundary(tree, fn, kind, added = null) {
  const rest = tree.body.filter(n => n !== added);
  return fingerprint(
    kind === 'sharedGuard' ? rest.map(n => (n === fn ? { ...fn, body: null } : n)) : rest.filter(n => n !== fn)
  );
}

export function consolidations(modules) {
  const candidates = new Map(),
    found = new Map();
  for (const source of modules) {
    if (source.bytes < 1024) continue;
    for (const { kind, key, fn } of helpers(source)) {
      if (!key || found.has(kind)) continue;
      const prior = candidates.get(kind + key);
      if (!prior) {
        candidates.set(kind + key, { source, fn });
        continue;
      }
      if (source === prior.source) continue;
      const original = prior.source;
      const before = original.metrics.statements + source.metrics.statements;
      if (before < 40) continue;
      const left = boundary(original.metrics.tree, prior.fn, kind);
      const right = boundary(source.metrics.tree, fn, kind);
      if (!left || !right) continue;
      const guard = kind === 'sharedGuard';
      found.set(kind, {
        kind,
        path: 'web' + original.name,
        consumer: 'web' + source.name,
        primary: prior.fn.id.name,
        secondary: fn.id.name,
        left,
        right,
        key,
        before,
        limit: before - 1,
        title: guard ? 'Centralise duplicated format validation' : 'Consolidate repeated value normalization',
        reason: guard
          ? 'Two modules independently validate the same input format.'
          : 'Two modules maintain identical standalone value transformations.'
      });
    }
  }
  return [...found.values()];
}

export function consolidationGoal(plan) {
  const guard = plan.kind === 'sharedGuard';
  return [
    'In one maintenance ticket consolidate the common logic of ' +
      plan.primary +
      ' in ' +
      plan.path +
      ' and ' +
      plan.secondary +
      ' in ' +
      plan.consumer +
      '.',
    'Create one dependency-free web/<name>.mjs containing only one directly exported synchronous function declaration (export function), with one input parameter.',
    guard
      ? 'Move the duplicated anchored regular expression and common input validation into that one function. Test the identical regex literal directly on its parameter with .test(). Move shared parsing and validity checks as well. Preserve all edge cases, invalid results, calendar semantics where applicable and public behavior. Return the validated or parsed result so both callers can use it.'
      : 'Move the identical private function unchanged to the new module. Keep its exact name, parameter and implementation. Remove both old declarations.',
    'Each original module must add a static relative named import of that same function, alone, without aliasing.',
    guard
      ? 'Keep both private functions, preserving names and parameters. Edit only those two bodies. Start each with const parsed = helper(firstParameter) using the actual imported name and original first parameter, and use that result. Remove both copies of the regex. No other changes in either caller.'
      : 'Keep all call sites and all other code unchanged in both files.',
    'Reduce the two original files combined from ' +
      plan.before +
      ' to at most ' +
      plan.limit +
      ' statements and declarations. Count non-block, non-empty statements plus variable, function and class declarations. Keep the helper independent of all network, DOM and storage APIs.',
    'In the new test directly call this helper via a static named import from its new module. Test boundaries and exercise both original public behaviors.'
  ];
}

function imported(tree, path, name) {
  const imports = tree.body.filter(n => n.type === 'ImportDeclaration' && n.source.value === path);
  if (imports.length !== 1 || imports[0].specifiers.length !== 1) return;
  const spec = imports[0].specifiers[0];
  if (spec.type === 'ImportSpecifier' && spec.imported.name === name && spec.local.name === name) return imports[0];
}

function usesGuard(fn, name, key) {
  if (!fn) return false;
  const [first, ...rest] = fn.body.body;
  const binding =
    first?.type === 'VariableDeclaration' &&
    first.kind === 'const' &&
    first.declarations.length === 1 &&
    first.declarations[0];
  const call = binding?.init;
  if (
    !binding ||
    binding.id.type !== 'Identifier' ||
    call?.type !== 'CallExpression' ||
    call.callee.name !== name ||
    call.arguments.length !== 1 ||
    call.arguments[0].type !== 'Identifier' ||
    call.arguments[0].name !== fn.params[0]?.name
  )
    return false;
  let used = false;
  for (const statement of rest) {
    for (const child of nodes(statement)) {
      if (
        child.type === 'ImportExpression' ||
        (child.type === 'Identifier' &&
          [
            'fetch',
            'fetchImpl',
            'globalThis',
            'window',
            'document',
            'localStorage',
            'sessionStorage',
            'require',
            'process',
            'eval',
            'Function'
          ].includes(child.name))
      )
        return false;
      if (child.regex && fingerprint(child.regex) === key) return false;
      if (
        ['ReturnStatement', 'IfStatement', 'VariableDeclaration'].includes(statement.type) &&
        child.type === 'Identifier' &&
        child.name === binding.id.name
      )
        used = true;
    }
  }
  return used;
}

export function verifyConsolidation(plan, main, consumer, part, tests, module) {
  const declaration = part.tree.body[0];
  const fn = declaration?.declaration;
  if (
    part.tree.body.length !== 1 ||
    declaration?.type !== 'ExportNamedDeclaration' ||
    fn?.type !== 'FunctionDeclaration' ||
    fn.generator ||
    fn.params.length !== 1 ||
    fn.params[0].type !== 'Identifier' ||
    part.linked ||
    part.asynchronous ||
    part.host ||
    part.network ||
    part.dom
  )
    return 'Use a standalone synchronous export function with one input and no other module statements or I/O.';
  const name = fn.id.name;
  if (!tests.uses('../' + module).includes(name)) return 'Directly call the shared named export from the new test.';
  if (plan.kind === 'sharedHelper') {
    if (fingerprint(fn) !== plan.key) return 'Move the original normalization function unchanged.';
  } else {
    let occurrences = 0;
    for (const statement of fn.body.body) {
      if (!['IfStatement', 'ReturnStatement', 'VariableDeclaration'].includes(statement.type)) continue;
      for (const node of nodes(statement)) {
        if (pattern(node, fn.params[0].name) === plan.key) occurrences++;
      }
    }
    if (occurrences !== 1)
      return 'Use the original anchored regex literal once with .test() on the shared function parameter.';
  }
  for (const [client, original, hash] of [
    [main, plan.primary, plan.left],
    [consumer, plan.secondary, plan.right]
  ]) {
    const added = imported(client.tree, './' + module.slice(4), name);
    if (!added || !client.calls.has(name))
      return 'Both modules must import and call the same named function without aliases.';
    const target = client.tree.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === original);
    if (plan.kind === 'sharedGuard' && !usesGuard(target, name, plan.key))
      return 'Start each targeted function with a const binding calling the shared validation helper on its first argument. Use the result and remove duplicate regex checks.';
    if (boundary(client.tree, target, plan.kind, added) !== hash)
      return 'Preserve every other declaration, signature, import, export and call site in both modules.';
  }
}

import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { consolidations, consolidationGoal, verifyConsolidation } from './goal-consolidation.mjs';

const consolidated = plan => ['sharedGuard', 'sharedHelper'].includes(plan.kind);

// Only the coordinator can ask for a structural change. Parse the verified
// source as data. Never load a worker's code or send its text to the planner.
export const architectureRequest = Symbol('architectureRequest');
const maxBytes = 256 * 1024;
const filename = /^\/[a-zA-Z][a-zA-Z0-9_-]{0,60}\.m?js$/;

function inspect(bytes) {
  if (!bytes?.length || bytes.length > maxBytes) return;
  const source = bytes.toString('utf8');
  let tree;
  try {
    tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch {
    return;
  }
  const calls = new Set();
  const imports = new Map();
  const dependencies = [];
  const constructed = new Set();
  const errors = new Set();
  const exports = new Set();
  let network = false,
    host = false,
    asynchronous = false,
    guards = 0;
  let statements = 0,
    functions = 0,
    dom = 0,
    awaits = 0,
    linked = false;
  // Iterative traversal avoids an untrusted expression exhausting our stack.
  const stack = [tree];
  while (stack.length) {
    const node = stack.pop();
    const type = node.type;
    if (
      (type.endsWith('Statement') && !['EmptyStatement', 'BlockStatement'].includes(type)) ||
      ['FunctionDeclaration', 'ClassDeclaration', 'VariableDeclaration'].includes(type)
    )
      statements++;
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(type)) functions++;
    if (type === 'AwaitExpression') awaits++;
    if (node.async || type === 'AwaitExpression') asynchronous = true;
    if (type === 'Identifier') {
      if (['fetch', 'fetchImpl', 'XMLHttpRequest'].includes(node.name)) network = true;
      if (
        [
          'document',
          'window',
          'globalThis',
          'localStorage',
          'sessionStorage',
          'indexedDB',
          'navigator',
          'process',
          'require',
          'WebSocket',
          'eval',
          'Function'
        ].includes(node.name)
      )
        host = true;
    }
    if (type === 'NewExpression' && node.callee.type === 'Identifier') constructed.add(node.callee.name);
    if (type === 'UnaryExpression' && node.operator === 'typeof') guards++;
    if (type === 'ExportNamedDeclaration') {
      const cls = node.declaration;
      if (
        cls?.type === 'ClassDeclaration' &&
        cls.superClass?.name === 'Error' &&
        /^[A-Z][a-zA-Z0-9]{0,48}Error$/.test(cls.id.name)
      )
        errors.add(cls.id.name);
      for (const spec of node.specifiers)
        if (!node.source && spec.local.name === spec.exported.name) exports.add(spec.local.name);
    }
    if (type === 'CallExpression') {
      const { object, property } = node.callee;
      if (
        (object?.name === 'Number' && ['isSafeInteger', 'isFinite', 'isInteger'].includes(property?.name)) ||
        (object?.name === 'Array' && property?.name === 'isArray') ||
        (object?.regex && property?.name === 'test')
      )
        guards++;
      if (node.callee.type === 'Identifier') calls.add(node.callee.name);
      if (
        ['createElement', 'querySelector', 'addEventListener', 'replaceChildren'].includes(node.callee.property?.name)
      )
        dom++;
    }
    if (type === 'ImportDeclaration') {
      for (const spec of node.specifiers)
        if (spec.type === 'ImportSpecifier') imports.set(spec.local.name, [node.source.value, spec.imported.name]);
    }
    if (type === 'ImportExpression' || node.source) {
      linked = true;
      dependencies.push({
        source: node.source.value,
        declaration: node.type === 'ImportDeclaration',
        start: node.source.start,
        end: node.source.end,
        specifiers: node.specifiers
      });
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) stack.push(child);
      } else if (value?.type) stack.push(value);
    }
  }
  // Only the source literal of the consumer's import may be rewritten.
  // Persist the fingerprint, never the source text, in the structural plan.
  const consumerHash = path => {
    const ref = dependencies.find(d => d.declaration && d.source === path);
    if (ref)
      return createHash('sha256')
        .update(source.slice(0, ref.start))
        .update('\0')
        .update(source.slice(ref.end))
        .digest('hex');
  };
  const uses = path =>
    [...calls]
      .filter(name => imports.get(name)?.[0] === path)
      .map(name => imports.get(name)[1])
      .filter(Boolean);
  const constructs = (path, name) =>
    constructed.has(name) && imports.get(name)?.[0] === path && imports.get(name)?.[1] === name;
  return {
    tree,
    calls,
    statements,
    functions,
    dom,
    awaits,
    uses,
    consumerHash,
    linked,
    guards,
    asynchronous,
    network,
    host,
    dependencies,
    constructed,
    constructs,
    errors,
    exports
  };
}

// A consumer importing only the client's error class crosses an avoidable
// dependency boundary. Keep this pass local to two existing sibling modules.
function sharedContract(source, modules) {
  const relative = '.' + source.name;
  for (const consumer of modules) {
    if (consumer === source || consumer.metrics.network) continue;
    const refs = consumer.metrics.dependencies.filter(d => d.source === relative);
    if (refs.length !== 1 || !refs[0].declaration || refs[0].specifiers?.length !== 1) continue;
    const spec = refs[0].specifiers[0];
    const error = spec.local.name;
    if (
      source.metrics.errors.has(error) &&
      source.metrics.constructed.has(error) &&
      consumer.metrics.constructs(relative, error)
    ) {
      return {
        kind: 'sharedError',
        path: 'web' + source.name,
        consumer: 'web' + consumer.name,
        error,
        consumerHash: consumer.metrics.consumerHash(relative),
        before: source.metrics.statements,
        limit: source.metrics.statements - 1,
        title: 'Decouple shared errors from the network client',
        reason: 'Another module depends on a network client solely to construct its error type.'
      };
    }
  }
}

export function architectureOpportunity(files, eligible = () => true) {
  return architectureOpportunities(files).find(eligible);
}

export function architectureOpportunities(files) {
  // Bound analysis even for a release with thousands of assets. Skip bundles
  // and nested vendor trees. Smaller consumers can still reveal coupling.
  const modules = [...files]
    .filter(([name, file]) => filename.test(name) && file.body.length <= maxBytes)
    .sort(([a, x], [b, y]) => y.body.length - x.body.length || (a < b ? -1 : 1))
    .slice(0, 8)
    .map(([name, file]) => ({ name, bytes: file.body.length, metrics: inspect(file.body) }))
    .filter(m => m.metrics);
  const plans = consolidations(modules);
  for (const source of modules) {
    const { metrics, name, bytes } = source;
    if (bytes < 4096 || metrics.awaits < 2) continue;
    const before = metrics.statements;
    const common = { path: 'web' + name, before, limit: Math.floor(before * 0.9) };
    if (metrics.network && !metrics.dom && before >= 80 && metrics.functions >= 6) {
      const shared = sharedContract(source, modules);
      if (shared) plans.push(shared);
      if (metrics.guards >= 6)
        plans.push({
          ...common,
          kind: 'validation',
          guards: metrics.guards,
          title: 'Isolate data validation from network requests',
          reason: 'One client combines network calls with ' + metrics.guards + ' data shape and type checks.'
        });
    }
    if (metrics.dom >= 2 && metrics.functions >= 12 && before >= 180)
      plans.push({
        ...common,
        reason: 'One module combines UI and asynchronous operations across ' + before + ' statements and declarations.'
      });
  }
  const rank = plan =>
    plan.kind === 'sharedError' ? 0 : plan.kind === 'sharedGuard' ? 1 : plan.kind === 'sharedHelper' ? 3 : 2;
  return plans.sort((a, b) => rank(a) - rank(b) || b.before - a.before);
}

export function architectureGoal(plan) {
  const { path, before, limit } = plan;
  const shared = plan.kind === 'sharedError';
  const validation = plan.kind === 'validation';
  const task = consolidated(plan)
    ? consolidationGoal(plan)
    : shared
      ? [
          'Decouple ' + plan.consumer + ' from ' + path + ' in one focused maintenance ticket.',
          'Move the exported Error subclass and its error messages from ' +
            path +
            ' into one new dependency-free web/<name>.mjs. Keep the exact class name, behavior and constructor. Declare it there using export class extending Error.',
          'Both original files must statically import the same named class directly from this module without aliases, and use new to construct it. In ' +
            path +
            ' preserve the original public export with export { ClassName } of that local binding.',
          'In ' +
            plan.consumer +
            ' change only the import path literal. Keep all other bytes of that file unchanged, including whitespace. Remove its direct dependency on ' +
            path +
            '. Keep network and storage code out of the new module. Do not change any request, permission, storage or retry logic.',
          'Test the new class via direct named import from the new module and new construction, including error code, message, status, and identity with the original export.'
        ]
      : [
          'Refactor ' + path + ' as one focused maintenance ticket.',
          validation
            ? 'Separate pure, synchronous record validation from network operations. Move at least three data guards into independently callable functions in a new dependency-free web/<name>.mjs. Guards include typeof, Array.isArray, Number.isInteger, Number.isSafeInteger, Number.isFinite and regex literal tests. Move the actual checks out of the client. Keep network, storage, globals and error handling in the original. Preserve every validation rule.'
            : 'It mixes UI and asynchronous work. Extract one cohesive responsibility such as view rendering into a new dependency-free web/<name>.mjs.',
          'Use a narrow interface with explicit inputs. Keep orchestration in the original.',
          'Reduce the original from ' + before + ' to at most ' + limit + ' statements and declarations.',
          'Move enough real behavior to comfortably clear the 10% reduction. The new module must have ' +
            (validation ? 10 : 15) +
            ' to ' +
            limit +
            ' statements and declarations. Count non-block, non-empty statements plus variable, function and class declarations, excluding imports and export wrappers.',
          'Both the original and the new test must use static relative named imports and directly call the same exported function from the new module.'
        ];
  return [
    ...task,
    'No imports or re-exports from dependencies in the new module.',
    'Add one new test/<name>.test.mjs with additional discoverable node:test cases for normal and boundary behavior.',
    'Use letters, digits and hyphens in new file names. Document the boundary in README.md.',
    'No other file changes. Keep all existing tests and peyton.browser.json byte-for-byte unchanged. Preserve all behavior, public APIs, storage, permissions and deployment. No external actions.'
  ].join(' ');
}

function verifyContract(plan, main, part, tests, module, consumer) {
  const local = './' + module.slice(4);
  const name = plan.error;
  if (
    !consumer ||
    !part.errors.has(name) ||
    part.linked ||
    part.host ||
    part.network ||
    part.asynchronous ||
    !main.exports.has(name) ||
    !main.constructs(local, name) ||
    !consumer.constructs(local, name) ||
    !tests.constructs('../' + module, name)
  )
    return 'Export the original Error class from a standalone module. Import it by name without aliases and construct it in both original files and the new test. Re-export the imported binding from the client.';
  if (consumer.consumerHash(local) !== plan.consumerHash)
    return 'Restore the original consumer exactly, changing only the import path literal to the new module.';
}

// Structural evidence is independent from model review and from the clean
// regression suite. A whitespace change, detached helper or a wholesale move
// into an equally large module cannot meet this contract.
export function checkArchitecture(plan, inherited, files, candidate) {
  const { path, before, limit } = plan;
  const dual = consolidated(plan);
  const pair = dual || plan.kind === 'sharedError';
  if (
    Object.entries(inherited).some(
      ([name, file]) =>
        name !== path &&
        !(pair && name === plan.consumer) &&
        name !== 'README.md' &&
        (file.sha256 !== files[name]?.sha256 || file.mode !== files[name]?.mode)
    )
  )
    return {
      error:
        'Restore all inherited files except ' +
        path +
        (pair ? ', ' + plan.consumer : '') +
        ' and README.md, including the original tests and journey.'
    };
  const added = [...candidate.keys()].filter(name => !Object.hasOwn(inherited, name));
  const module = added.find(name => /^web\/[a-zA-Z0-9-]+\.mjs$/.test(name));
  const test = added.find(name => /^test\/[a-zA-Z0-9-]+\.test\.mjs$/.test(name));
  if (!module || !test || added.length !== 2)
    return { error: 'Add only web/<name>.mjs and test/<name>.test.mjs for the extraction.' };
  const main = inspect(candidate.get(path));
  const part = inspect(candidate.get(module));
  const tests = inspect(candidate.get(test));
  if (!main || !part || !tests) return { error: 'Use valid ES modules of at most 256 KiB each.' };
  const shared = plan.kind === 'sharedError',
    validation = plan.kind === 'validation';
  const consumer = pair ? inspect(candidate.get(plan.consumer)) : null;
  if (pair && !consumer) return { error: 'Preserve both original modules.' };
  const after = main.statements + (dual ? consumer.statements : 0);
  const minimum = shared || dual ? 2 : validation ? 10 : 15;
  if (after > limit || part.statements > limit || part.statements < minimum)
    return {
      error:
        'Extract cohesive behavior. Original and extracted statement counts are ' +
        after +
        ' and ' +
        part.statements +
        '. Maximum ' +
        limit +
        ' each, minimum ' +
        minimum +
        ' extracted.'
    };
  const tested = new Set(tests.uses('../' + module));
  if (dual) {
    const error = verifyConsolidation(plan, main, consumer, part, tests, module);
    if (error) return { error };
  } else if (shared) {
    const error = verifyContract(plan, main, part, tests, module, consumer);
    if (error) return { error };
  } else if (part.linked || !main.uses('./' + module.slice(4)).some(name => tested.has(name)))
    return {
      error:
        'Use a dependency-free module. Both the original and the new test must import by name and directly call the same exported function.'
    };
  if (
    validation &&
    (main.guards > plan.guards - 3 ||
      part.guards < 3 ||
      part.network ||
      part.host ||
      part.dom ||
      part.asynchronous ||
      !main.network)
  )
    return {
      error: 'Move at least three guards into a pure synchronous module. Keep network and host access in the original.'
    };
  return {
    architecture: {
      ...(plan.kind ? { kind: plan.kind } : {}),
      before,
      after,
      extracted: part.statements
    }
  };
}

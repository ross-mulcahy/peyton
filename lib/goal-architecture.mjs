import { parse } from 'acorn';

// Only the coordinator can ask for a structural change. Parse the verified
// source as data. Never load a worker's code or send its text to the planner.
export const architectureRequest = Symbol('architectureRequest');
const maxBytes = 256 * 1024;
const filename = /^\/[a-zA-Z][a-zA-Z0-9_-]{0,60}\.m?js$/;

function inspect(bytes) {
  if (!bytes?.length || bytes.length > maxBytes) return;
  let tree;
  try {
    tree = parse(bytes.toString('utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
  } catch {
    return;
  }
  const calls = new Set();
  const imports = new Map();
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
    if (type === 'CallExpression') {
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
    if (type === 'ImportExpression' || node.source) linked = true;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) stack.push(child);
      } else if (value?.type) stack.push(value);
    }
  }
  const uses = path => [...calls].filter(name => imports.get(name)?.[0] === path).map(name => imports.get(name)[1]);
  return { statements, functions, dom, awaits, uses, linked };
}

export function architectureOpportunity(files) {
  // Bound analysis even for a release with thousands of assets. Skip bundles,
  // nested vendor trees, and scripts with no sign of multiple responsibilities.
  const candidates = [...files]
    .filter(([name, file]) => filename.test(name) && file.body.length >= 4096 && file.body.length <= maxBytes)
    .sort(([a, x], [b, y]) => y.body.length - x.body.length || (a < b ? -1 : 1))
    .slice(0, 4);
  let best;
  for (const [name, file] of candidates) {
    const metrics = inspect(file.body);
    if (
      !metrics ||
      metrics.dom < 2 ||
      metrics.awaits < 2 ||
      metrics.functions < 12 ||
      metrics.statements < 180 ||
      metrics.statements <= (best?.before ?? 0)
    )
      continue;
    const before = metrics.statements;
    best = {
      path: 'web' + name,
      before,
      limit: Math.floor(before * 0.9),
      reason: 'One module combines UI and asynchronous operations across ' + before + ' statements and declarations.'
    };
  }
  return best;
}

export function architectureGoal({ path, before, limit }) {
  return (
    'Refactor ' +
    path +
    ' as one focused maintenance ticket. It mixes UI and asynchronous work. ' +
    'Extract one cohesive responsibility such as view rendering into a new dependency-free web/<name>.mjs. ' +
    'Use a narrow interface with explicit inputs. Keep orchestration in the original. No imports or re-exports from dependencies in the new module. ' +
    'Reduce the original from ' +
    before +
    ' to at most ' +
    limit +
    ' statements and declarations. ' +
    'Move enough real behavior to comfortably clear the 10% reduction. The new module must have 15 to ' +
    limit +
    ' statements and declarations. Count non-block, non-empty statements plus variable, function and class declarations, excluding imports and export wrappers. ' +
    'Add one new test/<name>.test.mjs with additional discoverable node:test cases for normal and boundary behavior. ' +
    'Both the original and the new test must use static relative named imports and directly call the same exported function from the new module. ' +
    'Use letters, digits and hyphens in new file names. Document the boundary in README.md. ' +
    'No other file changes. Keep all existing tests and peyton.browser.json byte-for-byte unchanged. Preserve all behavior, public APIs, storage, permissions and deployment. No external actions.'
  );
}

// Structural evidence is independent from model review and from the clean
// regression suite. A whitespace change, detached helper or a wholesale move
// into an equally large module cannot meet this contract.
export function checkArchitecture(plan, inherited, files, candidate) {
  const { path, before, limit } = plan;
  if (
    Object.entries(inherited).some(
      ([name, file]) =>
        name !== path &&
        name !== 'README.md' &&
        (file.sha256 !== files[name]?.sha256 || file.mode !== files[name]?.mode)
    )
  )
    return {
      error: 'Restore all inherited files except ' + path + ' and README.md, including the original tests and journey.'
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
  if (main.statements > limit || part.statements > limit || part.statements < 15)
    return {
      error:
        'Extract cohesive behavior. Original and extracted statement counts are ' +
        main.statements +
        ' and ' +
        part.statements +
        '. Maximum ' +
        limit +
        ' each, minimum 15 extracted.'
    };
  const tested = new Set(tests.uses('../' + module));
  if (part.linked || !main.uses('./' + module.slice(4)).some(name => tested.has(name)))
    return {
      error:
        'Use a dependency-free module. Both the original and the new test must import by name and directly call the same exported function.'
    };
  return { architecture: { before, after: main.statements, extracted: part.statements } };
}

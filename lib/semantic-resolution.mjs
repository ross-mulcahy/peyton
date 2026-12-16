import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { inspectPython } from './semantic-python.mjs';
const exec = promisify(execFile);

// Never feed a project to a provider. The parser sees verified buffers in a
// private directory and can only propose replacements for disputed regions.
function splitDiff(text, expected) {
  const pieces = [],
    regions = [];
  let start = 0;
  const boundary = /^<<<<<<< left\r?\n|^\|{7} base\r?\n|^=======\r?\n|^>>>>>>> right(?:\r?\n|$)/gm;
  let chunk = [];
  for (const mark of text.matchAll(boundary)) {
    const part = text.slice(start, mark.index);
    start = mark.index + mark[0].length;
    if (mark[0][0] === '<') {
      pieces.push(part);
      chunk = [];
    } else chunk.push(part);
    if (mark[0][0] === '>') {
      if (chunk.length !== 3) throw Error('Incomplete conflict');
      regions.push([chunk[1], chunk[0], chunk[2]]);
    }
  }
  pieces.push(text.slice(start));
  if (regions.length !== expected || pieces.length !== expected + 1) throw Error('Unexpected region count');
  return { regions, pieces };
}

// JSON objects are keyed collections. Arrays and scalar values are atomic.
// Reject duplicate keys (including escaped equivalents) and lossy numbers.
function parseObject(bytes) {
  const text = bytes.toString();
  let keys = 0;
  const value = JSON.parse(text, (_, v) => {
    if (typeof v === 'number' && (!Number.isSafeInteger(v) || Object.is(v, -0))) throw Error('Unsafe number');
    if (v && typeof v === 'object' && !Array.isArray(v)) keys += Object.keys(v).length;
    return v;
  });
  const strings = text.match(/"(?:[^"\\]|\\.)*"\s*:?/g) ?? [];
  if (
    keys !== strings.filter(s => s.endsWith(':')).length ||
    /[.eE]/.test(text.replace(/"(?:[^"\\]|\\.)*"|true|false|null/g, ''))
  )
    throw Error('Ambiguous JSON');
  return value;
}
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
function mergeObject(base, left, right, depth = 0) {
  if (isDeepStrictEqual(left, right) || isDeepStrictEqual(right, base)) return left;
  if (isDeepStrictEqual(left, base)) return right;
  if (depth > 64 || ![base, left, right].every(record)) throw Error('Conflicting values');
  const output = Object.create(null);
  for (const key of new Set([base, left, right].flatMap(v => Object.keys(v)))) {
    const value = mergeObject(...[base, left, right].map(v => (Object.hasOwn(v, key) ? v[key] : undefined)), depth + 1);
    if (value !== undefined) output[key] = value;
  }
  return output;
}

// Only combine an unambiguous change to a declaration or leading
// initializer argument with an independent trailing addition. No arbitrary
// statements, expression rewrites, default values or overload selection.
function swiftRegion([base, left, right], sources, context) {
  if (!base || Math.max(base.length, left.length, right.length) > 2048) return {};
  // Do not interpret examples embedded in a multiline string or block
  // comment as executable declarations.
  if (
    [base, left, right].some((part, i) => {
      const source = sources[i];
      const needle = source.indexOf(part) === source.lastIndexOf(part) ? part : context + part;
      const start = source.indexOf(needle);
      if (start < 0 || source.lastIndexOf(needle) !== start) return true;
      const prefix = source.slice(0, start);
      return (
        (prefix.match(/"""/g)?.length ?? 0) % 2 !== 0 ||
        (prefix.match(/\/\*/g)?.length ?? 0) !== (prefix.match(/\*\//g)?.length ?? 0)
      );
    })
  )
    return {};
  const property = /^( *)let ([A-Za-z_]\w*): [A-Za-z_]\w*(?:\.\w+)*\n$/;
  const call = /^( *[A-Z]\w*\()([a-zA-Z_]\w*): [a-zA-Z_]\w*(?:\.\w+)*, (.*\n)$/;
  for (const [edit, addition] of [
    [left, right],
    [right, left]
  ]) {
    const b = base.match(property),
      e = edit.match(property),
      a = addition.slice(base.length).match(property);
    if (b && e && a && addition.startsWith(base) && b[1] === e[1] && a[1] === b[1] && a[2] !== b[2] && a[2] !== e[2])
      return { code: edit + a[0], rule: 'property' };
    const old = base.match(call),
      change = edit.match(call);
    if (!old || !change || old[1] !== change[1] || old[3] !== change[3]) continue;
    const prefix = base.slice(0, -old[3].length);
    if (!addition.startsWith(prefix) || !addition.endsWith(old[3])) continue;
    const extra = addition.slice(prefix.length, -old[3].length);
    const label = extra.match(/^([a-zA-Z_]\w*): [a-zA-Z_]\w*(?:\.\w+)*, $/);
    if (label && label[1] !== old[2] && label[1] !== change[2])
      return { code: edit.slice(0, -old[3].length) + extra + old[3], rule: 'argument' };
  }
  return {};
}

export async function semanticMerge(path, dir, inputs, output, count, budget) {
  if (count > 64 || budget.signal?.aborted) return null;
  const options = () => {
    const timeout = Math.min(3000, budget.deadline - Date.now());
    if (timeout <= 0 || --budget.calls < 0) throw Error('Parser budget reached');
    return {
      cwd: dir,
      env: { PATH: '/usr/bin:/bin', HOME: dir },
      timeout,
      signal: budget.signal,
      maxBuffer: 4 * 1024 * 1024
    };
  };
  if (path.endsWith('.json')) {
    const [base, left, right] = inputs.map(parseObject);
    const merged = mergeObject(base, left, right);
    const bytes = Buffer.from(JSON.stringify(merged, null, 2) + '\n');
    if (!count) {
      if (!isDeepStrictEqual(parseObject(output), JSON.parse(bytes.toString()))) throw Error('Inconsistent JSON merge');
      return null;
    }
    return { bytes, semantic: { total: count, resolved: count, rules: ['object'], hazards: [] } };
  }
  if (!path.endsWith('.py') && (!path.endsWith('.swift') || (!count && !budget.repair))) return null;
  const { regions, pieces } = splitDiff(output.toString(), count);
  let changes;
  if (path.endsWith('.py')) {
    await writeFile(join(dir, 'regions'), JSON.stringify(regions), { mode: 0o600 });
    await writeFile(join(dir, 'pieces'), JSON.stringify(pieces), { mode: 0o600 });
    const { stdout } = await exec('/usr/bin/python3', ['-I', '-S', '-B', '-c', inspectPython], options());
    if (!count) return null;
    changes = JSON.parse(stdout);
  } else {
    const sources = inputs.map(b => b.toString());
    changes = regions.map((r, i) => swiftRegion(r, sources, pieces[i].split('\n').slice(-2).join('\n')));
  }
  if (changes.length !== count) throw Error('Incomplete comparison');
  if (budget.repair && changes.some(c => c.code === undefined)) {
    const replacements = budget.repair({ path, regions, pieces, changes, inputs });
    if (replacements) {
      for (const [index, code] of replacements) {
        if (!changes[index] || changes[index].code !== undefined) throw Error('Invalid replacement');
        changes[index] = { code, rule: 'model' };
      }
    }
  }
  const resolved = changes.filter(c => c.code !== undefined).length;
  const semantic = {
    total: count,
    resolved,
    rules: [...new Set(changes.map(c => c.rule).filter(Boolean))],
    hazards: [...new Set(changes.map(c => c.hazard).filter(Boolean))]
  };
  if (resolved !== count) {
    // Only store exact, unique locations. Repeated snippets and insertions
    // have no reliable base line, so leave those unnumbered.
    const source = inputs[0].toString();
    const lines = [];
    for (const [i, [original]] of regions.entries()) {
      if (!original || changes[i].code !== undefined) continue;
      const offset = source.indexOf(original);
      if (offset >= 0 && source.lastIndexOf(original) === offset)
        lines.push(source.slice(0, offset).split('\n').length);
      if (lines.length === 12) break;
    }
    return { bytes: null, semantic: { ...semantic, lines } };
  }
  const bytes = Buffer.from(pieces[0] + changes.map((c, i) => c.code + pieces[i + 1]).join(''));
  if (path.endsWith('.py') && semantic.rules.includes('model')) {
    // Parse the reconstructed module, including the duplicate-key and
    // declaration checks. Never execute a proposed implementation.
    await writeFile(join(dir, 'regions'), '[]', { mode: 0o600 });
    await writeFile(join(dir, 'pieces'), JSON.stringify([bytes.toString()]), { mode: 0o600 });
    await exec('/usr/bin/python3', ['-I', '-S', '-B', '-c', inspectPython], options());
  }
  if (path.endsWith('.swift')) {
    await writeFile(join(dir, 'candidate.swift'), bytes, { mode: 0o600 });
    await exec('/usr/bin/swiftc', ['-frontend', '-parse', 'candidate.swift'], options());
  }
  return count ? { bytes, semantic } : null;
}

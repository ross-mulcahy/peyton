import { execFile } from 'node:child_process';
import { writeFile, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { digest, safePayload } from './conflict-draft.mjs';
import { linkSteps, verifySteps } from './function-steps.mjs';
import { pythonLinks } from './function-python.mjs';
import { confined } from './verification.mjs';

const exec = promisify(execFile);
const options = (cwd, signal) => ({
  cwd,
  env: { PATH: '/usr/bin:/bin', HOME: cwd },
  signal,
  timeout: 3500,
  maxBuffer: 12 * 1024 * 1024
});
const unique = (text, part) => part.length && text.indexOf(part) >= 0 && text.indexOf(part) === text.lastIndexOf(part);
export async function python(data, dir, signal) {
  await writeFile(join(dir, 'functions.json'), JSON.stringify(data), { mode: 0o600 });
  const result = await exec('/usr/bin/python3', ['-I', '-S', '-B', '-c', pythonLinks], options(dir, signal));
  return JSON.parse(result.stdout);
}

function adjust(part, index, start, previous, replacement) {
  const piece = part.pieces[index];
  if (start < 0 || piece.slice(start, start + previous.length) !== previous) throw Error('Stale call site');
  return { index, start, length: previous.length, sha256: digest(piece), replacement };
}

async function linkPython(file, part, dir, signal) {
  if (!file.slots.some(s => /^def \w+\(/.test(s.base))) return;
  const found = await python({ sources: part.inputs.map(x => x.toString()), slots: file.slots }, dir, signal);
  if (!found) return;
  const { name, owner, params, args, helpers, old, fixed } = found;
  if (fixed.some(e => !safePayload(e.code))) return;
  let patch;
  if (old) {
    const i = part.pieces.findIndex(p => p.includes(old));
    if (i < 0 || !unique(part.pieces.join('\n'), old)) return;
    patch = adjust(part, i, part.pieces[i].indexOf(old), old, found.new);
  }
  const slots = file.slots.filter(s => !fixed.some(e => e.index === s.index));
  const signature = 'def ' + name + '(' + params.join(', ') + '):';
  for (const s of slots) {
    if (s.index > fixed[0].index && s.index < fixed[1].index) {
      s.linkedFunction = { signature, caller: owner, call: found.new, helpers };
      if (s.index === fixed[0].index + 1) s.before = (fixed[0].code + part.pieces[s.index]).slice(-800);
    }
    if (old) {
      s.before = s.before.replace(old, found.new);
      s.after = s.after.replace(old, found.new);
    }
  }
  file.slots = slots;
  return { name, owner, params, args, fixed, patch };
}

// The Swift parser supplies ranges and argument labels. Ignore overloads,
// anonymous owners, comments masquerading as declarations and partial tails.
export async function swift(source, dir, signal) {
  await writeFile(join(dir, 'link.swift'), source, { mode: 0o600 });
  const { stdout } = await exec('/usr/bin/swiftc', ['-frontend', '-dump-parse', 'link.swift'], options(dir, signal));
  const lines = source.split('\n'),
    functions = [];
  const re = /\(func_decl [^\n]*?range=\[link\.swift:(\d+):\d+ - line:(\d+):\d+\] "(\w+)\(([^"]*)\)"/g;
  for (const m of stdout.matchAll(re)) {
    const start = Number(m[1]) - 1,
      end = Number(m[2]) - 1;
    if (end <= start || lines[end]?.trim() !== '}') continue;
    functions.push({ name: m[3], labels: m[4], start, end, offset: m.index });
  }
  return { source, lines, functions, stdout };
}
function single(doc, name, labels = undefined) {
  const list = doc.functions.filter(f => f.name === name && (labels === undefined || f.labels === labels));
  return list.length === 1 ? list[0] : null;
}
function containing(doc, fragment) {
  if (!unique(doc.source, fragment)) return null;
  const line = doc.source.slice(0, doc.source.indexOf(fragment)).split('\n').length - 1;
  const list = doc.functions.filter(f => f.start < line && line < f.end);
  return list.length === 1 ? list[0] : null;
}
function parsedBody(doc, fn) {
  const tree = doc.stdout.slice(fn.offset);
  const end = tree.indexOf('(func_decl', 1);
  return end < 0 ? tree : tree.slice(0, end);
}
function methods(tree) {
  return tree
    .split('field="')
    .slice(1)
    .map(entry => entry.split('"', 1)[0]);
}
function tail(doc, owner, anchor) {
  const f = single(doc, owner.name, owner.labels);
  if (!f) return null;
  const body = doc.lines.slice(f.start, f.end).join('\n') + '\n';
  if (!unique(body, anchor)) return null;
  const text = body.slice(body.indexOf(anchor) + anchor.length);
  return text.length <= 4608 ? text : null;
}
const artifacts = text => Array.from(text.matchAll(/"([\w.-]+\.(?:png|json))"/g), m => m[1]);
// A memberwise initializer may now take the whole value. Only rebind a
// new read when the original initializer proves the exact member path.
function receiverScope(doc, owner, name, prop) {
  const ranges = [
    ...doc.stdout.matchAll(/\(struct_decl [^\n]*?range=\[link\.swift:(\d+):\d+ - line:(\d+):\d+\] "(\w+)"/g)
  ].filter(m => m[3] === owner);
  const fn = single(doc, name, '');
  if (ranges.length !== 1 || !fn) return;
  const start = Number(ranges[0][1]),
    end = Number(ranges[0][2]);
  if (fn.start <= start || fn.end >= end - 1 || !doc.lines[start].trim().startsWith('let ' + prop + ': ')) return;
  if (
    !/^ *func \w+\(\)[^{]*\{ *$/.test(doc.lines[fn.start]) ||
    doc.lines[fn.start].search(/\S/) !== doc.lines[start].search(/\S/)
  )
    return;
  return fn;
}
function linkReceiver(docs, merged, part) {
  const rules = part.changes.map(c => c.rule);
  const a = rules.indexOf('argument'),
    p = rules.indexOf('property');
  if (a < 0 || p < 0 || a !== rules.lastIndexOf('argument') || p !== rules.lastIndexOf('property')) return;
  const args = part.regions[a],
    props = part.regions[p];
  const match = args[0].match(/^ *(\w+)\((\w+): (\w+)\.(\w+), /);
  if (!match) return;
  const [, owner, old, newName, field] = match;
  const changed = props[1].startsWith(props[0]) ? 2 : 1;
  const added = 3 - changed;
  const init = owner + '(' + newName + ': ' + newName + ', ';
  if (
    old === newName ||
    props[0].trim() !== 'let ' + old + ': String' ||
    !props[changed].trim().startsWith('let ' + newName + ': ') ||
    !args[added].startsWith(match[0]) ||
    !args[changed].trimStart().startsWith(init) ||
    !part.changes[a].code.trimStart().startsWith(init) ||
    !unique(merged.source, owner + '(')
  )
    return;
  const reads = merged.lines.filter(l => !l.trimStart().startsWith('//') && new RegExp('\\b' + old + '\\b').test(l));
  if (!reads.length) return;
  const line = reads[0],
    fn = containing(merged, line);
  const preceding = line.slice(0, line.indexOf(old + '.'));
  if (
    reads.length !== 1 ||
    !fn ||
    !/^ +let \w+ = (?:\w+ && )?$/.test(preceding) ||
    !/^\.\w+\(/.test(line.slice(preceding.length + old.length)) ||
    !unique(line, old) ||
    line.includes(newName) ||
    docs[changed].source.includes(line) ||
    docs[0].source.includes(line) ||
    ![...docs, merged].every((doc, i) =>
      receiverScope(doc, owner, fn.name, i === changed || i === 3 ? newName : old)
    ) ||
    containing(docs[added], line)?.name !== fn.name ||
    merged.lines[fn.start + 1] !== line ||
    !parsedBody(merged, fn).includes('name="' + old + '" function_ref=unapplied')
  )
    throw Error('Ambiguous property reference');
  const index = part.pieces.findIndex(piece => piece.includes(line));
  if (index !== p + 1) throw Error('Unstable property reference');
  const replacement = newName + '.' + field;
  const patch = adjust(part, index, part.pieces[index].indexOf(line) + preceding.length, old, replacement);
  return {
    name: fn.name,
    owner,
    fixed: [],
    patches: [patch],
    receiver: { old, newName, field, lineDigest: digest(line.replace(old, replacement)) }
  };
}
async function linkSwift(file, part, dir, signal) {
  if (
    !part.changes.some(c => c.rule === 'property') &&
    file.slots.length < 2 &&
    !file.slots.some(s => s.base.includes('step =='))
  )
    return [];
  const docs = [];
  for (const bytes of part.inputs) docs.push(await swift(bytes.toString(), dir, signal));
  const [base, left, right] = docs;
  const variants = ['base', 'left', 'right'];
  const template =
    part.pieces[0] + part.changes.map((c, i) => (c.code ?? part.regions[i][1]) + part.pieces[i + 1]).join('');
  const merged = await swift(template, dir, signal);
  const links = [];
  const receiver = linkReceiver(docs, merged, part);
  if (receiver) links.push(receiver);
  const step = linkSteps(docs, merged, part, file);
  if (step) links.push(step);
  for (const body of file.slots) {
    const func = containing(left, body.left);
    if (
      !func ||
      !single(base, func.name) ||
      !single(left, func.name) ||
      !single(right, func.name) ||
      containing(right, body.right)?.name !== func.name ||
      single(right, func.name).labels === func.labels
    )
      continue;
    const call = 'self.' + func.name + '(';
    const target = single(merged, func.name);
    if (!target || ![func.labels, single(right, func.name).labels].includes(target.labels)) continue;
    for (const slot of file.slots) {
      if (slot === body) continue;
      const anchor = part.pieces[slot.index].split('\n').slice(-4).join('\n');
      const owner = containing(merged, anchor);
      if (!owner || owner.name === func.name) continue;
      if (!methods(parsedBody(merged, owner)).includes(func.name)) continue;
      const tails = docs.map(d => tail(d, owner, anchor));
      const current = tail(merged, owner, anchor);
      if (
        !current ||
        !current.startsWith(slot.left) ||
        !tails.every((text, i) => text?.startsWith(slot[variants[i]]) && text.includes(call))
      )
        continue;
      const extension = current.slice(slot.left.length);
      const index = slot.index + 1;
      if (!extension.includes(call) || !part.pieces[index].startsWith(extension)) continue;
      const patch = adjust(part, index, 0, extension, '');
      for (const [i, k] of variants.entries()) slot[k] = tails[i];
      slot.after = part.pieces[index].slice(extension.length, extension.length + 800);
      const signature = merged.lines
        .slice(target.start, target.start + 4)
        .join('\n')
        .split('{')[0]
        .trim();
      const names = [...new Set(artifacts(tails.slice(1).join('\n') + body.left + body.right))];
      const linkedFunction = { signature, caller: owner.name, artifacts: names, sections: [slot.id, body.id] };
      slot.linkedFunction = body.linkedFunction = linkedFunction;
      links.push({
        name: func.name,
        labels: target.labels,
        owner: owner.name,
        ownerLabels: owner.labels,
        trailingClosure: /\w+:\s*(?:@escaping\s*)?\([^)]*\)\s*->[^)]*\)$/.test(signature),
        names,
        patch,
        fixed: []
      });
      return links;
    }
  }
  return links;
}

export async function planFunctions(files, parts, dir, signal) {
  const links = [];
  for (const file of files) {
    signal.throwIfAborted();
    const part = parts.get(file.path);
    const plans = file.path.endsWith('.py')
      ? [await linkPython(file, part, dir, signal)]
      : await linkSwift(file, part, dir, signal);
    for (const plan of plans) if (plan) links.push({ ...plan, path: file.path, key: file.key });
  }
  return links;
}

export function applyLinks(proposed, links) {
  for (const { path, key, patch, patches, fixed } of links) {
    let file = proposed.find(f => f.key === key);
    if (!file) {
      file = { path, key, edits: [] };
      proposed.push(file);
    }
    file.edits.push(...fixed);
    if (patch) file.patch = patch;
    if (patches) file.patches = [...(file.patches ?? []), ...patches];
  }
}

// Recheck the full composition, including any independent third ticket.
// Every replay must also reproduce the checked candidate fingerprint.
export async function verifyFunctions(root, links, dir, signal) {
  for (const link of links) {
    const source = await readFile(await confined(await realpath(root), link.path), 'utf8');
    if (link.path.endsWith('.py')) {
      if (
        !(await python(
          { source, check: { name: link.name, params: link.params, args: link.args, owner: link.owner } },
          dir,
          signal
        ).catch(() => false))
      )
        throw Error('Call changed');
      continue;
    }
    const doc = await swift(source, dir, signal);
    if (link.receiver) {
      const { old, newName, field, lineDigest } = link.receiver;
      const fn = receiverScope(doc, link.owner, link.name, newName);
      if (
        !fn ||
        digest(doc.lines[fn.start + 1]) !== lineDigest ||
        !methods(parsedBody(doc, fn)).includes(field) ||
        parsedBody(doc, fn).includes('name="' + old + '" function_ref=unapplied')
      )
        throw Error('Property reference changed');
      continue;
    }
    if (link.steps) {
      verifySteps(doc, link);
      continue;
    }
    const owner = single(doc, link.owner, link.ownerLabels);
    const target = single(doc, link.name);
    if (!owner || target?.labels !== link.labels) throw Error('Missing function');
    const ownerTree = parsedBody(doc, owner);
    const paths = new Set(
      Array.from(
        (ownerTree + parsedBody(doc, target)).matchAll(/\(string_literal_expr [^\n]*?value="([\w.-]+\.(?:png|json))"/g),
        m => m[1]
      )
    );
    if (!methods(ownerTree).includes(link.name) || link.names.some(n => !paths.has(n))) throw Error('Missing path');
    const calls = doc.stdout.split('field="' + link.name + '" function_ref=unapplied').slice(1);
    if (!calls.length) throw Error('Missing calls');
    for (const entry of calls) {
      const labels = entry.slice(0, 640).match(/\(argument_list labels="([^"]+)"/)?.[1];
      if (
        !labels ||
        (labels !== target.labels && !(link.trailingClosure && labels === target.labels.replace(/\w+:$/, '_:')))
      )
        throw Error('Call labels changed');
    }
  }
}

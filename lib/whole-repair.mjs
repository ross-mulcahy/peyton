import { readFile, realpath } from 'node:fs/promises';
import { applyLinks, python, swift } from './function-repair.mjs';
import { digest, replayDraft, safePayload } from './conflict-draft.mjs';
import { repairPrompt } from './repair-contract.mjs';
import { confined } from './verification.mjs';

const sides = ['base', 'left', 'right'];
const limit = 8192,
  outputLimit = 12288;

// Use complete parsed declarations. The signature, closing brace and all
// neighbouring declarations stay outside the replacement.
async function ranges(path, source, dir, signal, max = limit) {
  const isSwift = path.endsWith('.swift');
  const functions = isSwift
    ? (await swift(source, dir, signal)).functions
    : await python({ ranges: source }, dir, signal);
  if (functions.length > 1024) return [];
  const lines = source.split('\n'),
    offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1) + line.length + 1);
  const result = [];
  for (const fn of functions) {
    const { name, start, end, labels } = fn;
    if (
      fn.eligible === false ||
      end - start > 160 ||
      functions.some(
        f => f !== fn && ((f.name === name && f.labels === labels) || (isSwift && start <= f.end && end >= f.start))
      )
    )
      continue;
    if (
      isSwift
        ? !/^ *(?:(?:private|public|fileprivate|static|mutating|override|final) )*func \w+\(/.test(lines[start])
        : !/^ *def \w+\(.*\).*:\s*$/.test(lines[start])
    )
      continue;
    let first = start;
    if (isSwift) while (first < end && !lines[first].trimEnd().endsWith('{')) first++;
    if (first >= end || first - start > 4) continue;
    if (
      isSwift &&
      lines
        .slice(start, first + 1)
        .join('\n')
        .split('{').length !== 2
    )
      continue;
    const from = offsets[first + 1],
      to = offsets[isSwift ? end : end + 1];
    if (to > source.length || from >= to || to - from > max) continue;
    const body = source.slice(from, to);
    if (
      Buffer.byteLength(body) > max ||
      /^\s*(?:#(?:if|elseif|else|endif|sourceLocation)\b|(?:func|def|class|struct|extension|enum|protocol|import)\s)/m.test(
        body
      )
    )
      continue;
    result.push({ name, from, to, header: source.slice(offsets[start], from), body });
  }
  return result;
}

// Project each choice onto exactly the same locally repaired context.
// Retain offsets independently of text uniqueness, including empty insertions.
async function project(file, part, fixed, side, dir, signal) {
  let source = part.pieces[0];
  const spans = [];
  for (const [index, c] of part.changes.entries()) {
    const slot = file.slots.find(s => s.index === index);
    const code = slot ? slot[side] : (c.code ?? fixed.get(index));
    if (typeof code !== 'string') throw Error('Incomplete projection');
    if (slot) spans.push({ slot, start: source.length, end: source.length + code.length });
    source += code + part.pieces[index + 1];
  }
  const groups = [];
  for (const fn of await ranges(file.path, source, dir, signal)) {
    const inside = spans.filter(s => fn.from <= s.start && s.end <= fn.to);
    if (!inside.length) continue;
    const first = inside[0],
      last = inside.at(-1);
    const prefix = first.start - fn.from,
      suffix = fn.to - last.end;
    // Do not swallow a local resolution or cross a second function.
    if (
      last.slot.index - first.slot.index + 1 !== inside.length ||
      prefix > part.pieces[first.slot.index].length ||
      suffix > part.pieces[last.slot.index + 1].length
    )
      continue;
    groups.push({
      ...fn,
      prefix,
      suffix,
      slots: inside.map(s => s.slot),
      before: source.slice(Math.max(0, fn.from - 800), fn.from),
      after: source.slice(fn.to, fn.to + 800)
    });
  }
  return groups;
}

export async function planBodies(files, parts, links, criteria, dir, signal) {
  const local = [];
  applyLinks(local, links);
  const plans = [];
  for (const file of files) {
    if (file.slots.length === 1 && !substantial(file.slots[0])) continue;
    const original = parts.get(file.path);
    const part = { ...original, pieces: original.pieces.slice() };
    const fixed = new Map(replayDraft({ files: local, dependencies: undefined }).repair(part) ?? []);
    const variants = [];
    for (const side of sides) {
      const groups = await project(file, part, fixed, side, dir, signal).catch(() => null);
      signal.throwIfAborted();
      if (!groups?.length) break;
      variants.push(groups);
    }
    if (variants.length !== 3) continue;
    const ids = new Map();
    for (const group of variants[0]) {
      const { slots, name, header, prefix, suffix, before, after } = group;
      if (slots.length === 1 && !substantial(slots[0])) continue;
      const matches = variants.map(gs =>
        gs.find(
          g =>
            g.header === header &&
            g.prefix === prefix &&
            g.suffix === suffix &&
            g.slots.length === slots.length &&
            g.slots.every((s, i) => s === slots[i])
        )
      );
      if (matches.some(m => !m)) continue;
      const first = slots[0].index,
        last = slots.at(-1).index;
      // Never let a wider body overwrite an independent local patch.
      const pieces = part.pieces.slice(first, last + 2);
      const guards = pieces.slice();
      guards[0] = guards[0].slice(guards[0].length - prefix);
      guards[guards.length - 1] = guards.at(-1).slice(0, suffix);
      const controls = guards
        .join('\n')
        .split('\n')
        .map(l => l.trim())
        .filter(l => /^(?:guard |assert\b|precondition\(|raise |throw |if |for |while |return\b)/.test(l));
      if (
        !original.pieces[first].endsWith(guards[0]) ||
        !original.pieces[last + 1].startsWith(guards.at(-1)) ||
        guards.slice(1, -1).some((text, i) => original.pieces[first + i + 1] !== text)
      )
        continue;
      const linked = slots.find(s => s.linkedFunction)?.linkedFunction;
      const id = slots[0].id;
      const body = {
        id,
        index: first,
        wholeFunction: {
          name,
          sections: slots.length,
          scope: 'body only',
          maxBytes: outputLimit,
          preserveControlLines: controls
        },
        before,
        after,
        base: matches[0].body,
        left: matches[1].body,
        right: matches[2].body,
        ...(linked ? { linkedFunction: linked } : {})
      };
      const pos = file.slots.indexOf(slots[0]);
      file.slots.splice(pos, slots.length, body);
      if (!safePayload(repairPrompt(criteria, files))) {
        file.slots.splice(pos, 1, ...slots);
        continue;
      }
      for (const slot of slots) ids.set(slot.id, id);
      plans.push({
        path: file.path,
        name,
        header,
        controls,
        body,
        span: { first, last, prefix, suffix, sha256: digest(JSON.stringify(pieces)) }
      });
    }
    for (const slot of file.slots) {
      const linked = slot.linkedFunction;
      if (linked?.sections) linked.sections = linked.sections.map(id => ids.get(id) ?? id);
    }
  }
  return plans;
}
function substantial(slot) {
  return (
    Math.max(slot.left.length, slot.right.length) >= 256 ||
    [slot.left, slot.right].every(s => s.trimEnd().split('\n').length >= 3)
  );
}

// A single model edit replaces the entire body. Account for all underlying
// conflict indices so replay can still require a complete three-way merge.
export function bindBodies(files, plans) {
  for (const { path, span, body, controls } of plans) {
    const file = files.find(f => f.path === path);
    const { code } = file.edits.find(e => e.index === span.first);
    // A linked helper can stay intact if its displaced evidence was
    // moved to the caller. verifyFunctions checks the parsed calls and paths.
    const linked = body.linkedFunction;
    const caller = plans.find(p => p.path === path && p.body.id === linked?.sections?.[0] && p.body !== body);
    const callerCode = caller && file.edits.find(e => e.index === caller.span.first).code;
    const moved = linked?.artifacts?.filter(
      a => !code.includes(a) && (body.left.includes(a) || body.right.includes(a))
    );
    const movedToCaller =
      callerCode && moved?.length && moved.every(a => callerCode.includes(a) && !caller.body.base.includes(a));
    if (
      Buffer.byteLength(code) > outputLimit ||
      code.trim() === body.base.trim() ||
      (!movedToCaller && [body.left, body.right].some(s => s.trim() === code.trim())) ||
      /^\s*(?:#(?:if|elseif|else|endif)\b|(?:func|def|class|struct|extension|enum|protocol|import)\s)/m.test(code)
    )
      throw Error('Invalid function body');
    const lines = code.split('\n').map(l => l.trim());
    let offset = 0;
    for (const statement of controls) {
      const at = lines.indexOf(statement, offset);
      if (at < 0) throw Error('Control changed');
      offset = at + 1;
    }
    (file.bodies ??= []).push(span);
    for (let i = span.first + 1; i <= span.last; i++) file.edits.push({ index: i, code: '' });
  }
}

// Reparse the actual result after composition with every independent ticket.
// A syntactically valid early dedent or closing brace would change this range.
export async function verifyBodies(root, files, plans, dir, signal) {
  for (const file of files) {
    const targets = plans.filter(p => p.path === file.path);
    if (!targets.length) continue;
    const source = await readFile(await confined(await realpath(root), file.path), 'utf8');
    const parsed = await ranges(file.path, source, dir, signal, outputLimit);
    for (const { header, span } of targets) {
      const { code } = file.edits.find(e => e.index === span.first);
      if (!parsed.some(fn => fn.header === header && fn.body === code)) throw Error('Function boundary changed');
    }
  }
}

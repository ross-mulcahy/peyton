// A clean textual merge can put two new runs of cases at the same
// position in a sequential dispatcher. Only move an identifiable suffix
// with a unique, direct continuation. Keep every statement of every case.
import { digest } from './conflict-draft.mjs';

function sequence(doc, fn) {
  const cases = [];
  const line = doc.lines[fn.start];
  if (!/func \w+\(_ step: Int, _ \w+: Int\)/.test(line)) return;
  let indent;
  for (let i = fn.start; i < fn.end; i++) {
    const text = doc.lines[i];
    if (/^\s*switch step \{$/.test(text) && doc.stdout.includes('(switch_stmt range=[link.swift:' + (i + 1) + ':')) {
      if (indent !== undefined) return;
      indent = text.slice(0, text.indexOf('switch'));
      continue;
    }
    if (indent === undefined || !text.startsWith(indent)) continue;
    if (text === indent + 'default:') {
      if (!cases.length || !doc.lines.slice(i, fn.end).some(l => l.includes(fn.name + '(step+1, 0)'))) return;
      for (const [j, c] of cases.entries()) {
        c.body = doc.lines.slice(c.line + 1, cases[j + 1]?.line ?? i).join('\n') + '\n';
      }
      return cases;
    }
    if (!text.startsWith(indent + 'case ')) continue;
    const hit = text.slice(indent.length).match(/^case (\d{1,3}):$/);
    if (!hit || !doc.stdout.includes('(case_stmt range=[link.swift:' + (i + 1) + ':')) return;
    if (cases.length >= 128) throw Error('Step limit');
    cases.push({ number: Number(hit[1]), line: i });
  }
}
const ordered = xs => xs?.every((c, i) => c.number === i);
const unique = (s, fragment) => s.indexOf(fragment) !== -1 && s.indexOf(fragment) === s.lastIndexOf(fragment);
function directCaller(doc, call) {
  const owners = doc.functions.filter(f => doc.lines.slice(f.start, f.end).some(l => l.trim() === call));
  return owners.length === 1 && unique(doc.source, call) ? owners[0].name : null;
}
function stageCode(slot, start, delta) {
  const original = slot.base.match(/^( +let \w+ = )step == (\d+) (\? .+\n)$/);
  if (!original) return;
  const ids = [Number(original[2])];
  if (ids[0] >= start) return;
  for (const text of [slot.left, slot.right]) {
    const match = text.match(/^( +let \w+ = )\[(\d+), (\d+)\]\.contains\(step\)\s+(\? .+\n)$/);
    if (!match || original[1] !== match[1] || original[2] !== match[2] || original[3] !== match[4]) return;
    const n = Number(match[3]);
    if (n >= start + delta) return;
    ids.push(n >= start ? n + delta : n);
  }
  if (new Set(ids).size !== 3) return;
  return original[1] + '[' + ids.sort((a, b) => a - b).join(', ') + '].contains(step) ' + original[3];
}

export function linkSteps(docs, merged, part, file) {
  for (const fn of merged.functions) {
    const all = sequence(merged, fn);
    if (!all || ordered(all)) continue;
    const versions = docs.map(d => d.functions.filter(f => f.name === fn.name));
    if (versions.some(fs => fs.length !== 1)) throw Error('Ambiguous steps');
    const [base, a, b] = versions.map(([f], i) => sequence(docs[i], f));
    if (![base, a, b].every(ordered)) throw Error('Ambiguous steps');
    const start = base.length;
    const first = all.findIndex((c, i) => c.number !== i);
    const delta = first - start;
    const suffix = all.slice(first);
    if (delta <= 0 || delta > 12 || suffix.length > 12 || suffix.some((c, i) => c.number !== start + i))
      throw Error('Ambiguous steps');
    const owners = [a, b].filter(
      cs => cs.length === start + suffix.length && suffix.every((c, i) => c.body === cs[start + i].body)
    );
    if (owners.length !== 1) throw Error('Ambiguous steps');
    const side = owners[0] === a ? 1 : 2;
    const inserted = side === 1 ? b : a;
    if (
      inserted.length !== first ||
      all[first - 1].body !== base.at(-1).body ||
      inserted.slice(start).some((c, i) => c.body !== all[start + i].body)
    )
      throw Error('Ambiguous steps');
    const call = fn.name + '(' + start + ', 0)';
    const jumps = [...merged.source.matchAll(new RegExp('\\b' + fn.name + '\\(\\s*(\\d+)\\s*,', 'g'))].filter(
      m => Number(m[1]) >= start
    );
    if (jumps.length !== 1 || Number(jumps[0][1]) !== start) throw Error('Additional continuation');
    const owner = directCaller(docs[side], call);
    if (
      !owner ||
      directCaller(merged, call) !== owner ||
      docs[0].source.includes(call) ||
      docs[3 - side].source.includes(call)
    )
      throw Error('Ambiguous continuation');
    const stage = file.slots.find(
      s => stageCode(s, start, delta) && merged.lines.slice(fn.start, fn.end).join('\n').includes(s.left)
    );
    if (!stage || !stage.left || !stage.right) throw Error('Ambiguous step labels');
    const code = stageCode(stage, start, delta);
    const patches = [];
    const replace = (fragment, from, to) => {
      const index = part.pieces.findIndex(s => s.includes(fragment));
      if (index < 0 || !unique(merged.source, fragment)) throw Error('Unbound step');
      const piece = part.pieces[index];
      patches.push({
        index,
        start: piece.indexOf(fragment) + fragment.indexOf(from),
        length: from.length,
        sha256: digest(piece),
        replacement: to
      });
    };
    for (const c of suffix) replace(merged.lines[c.line] + '\n' + c.body, String(c.number), String(c.number + delta));
    const next = fn.name + '(' + first + ', 0)';
    replace(call, call, next);
    file.slots = file.slots.filter(s => s !== stage);
    return {
      name: fn.name,
      owner,
      patches,
      fixed: [{ index: stage.index, code }],
      steps: { start, first, count: all.length, next, body: suffix.map(c => digest(c.body)) }
    };
  }
}

export function verifySteps(doc, link) {
  const fn = doc.functions.find(f => f.name === link.name);
  const all = fn && sequence(doc, fn);
  const { count, next, first, body } = link.steps;
  if (
    !ordered(all) ||
    all.length !== count ||
    directCaller(doc, next) !== link.owner ||
    body.some((h, i) => digest(all[first + i].body) !== h)
  )
    throw Error('Changed step sequence');
}

import { python } from './function-repair.mjs';
import { safePayload } from './conflict-draft.mjs';

// One side kept the exact base and appended a separate clause. Only
// preserve the append when the other edit retains the same boundary.
function appended(slot, part) {
  const { base, index } = slot;
  if (!base) return;
  for (const [edit, added] of [
    [slot.left, slot.right],
    [slot.right, slot.left]
  ]) {
    if (!added.startsWith(base) || !edit || edit === base || slot.left === slot.right) continue;
    const tail = added.slice(base.length);
    const call = base.match(/^ +guard (\w+)\("/)?.[1];
    if (
      call &&
      base.endsWith('),\n') &&
      edit.endsWith('),\n') &&
      !/[{};#]/.test(edit) &&
      edit.split('guard ' + call + '("').length === 2 &&
      part.pieces[index + 1].trimStart().startsWith(call + '("') &&
      tail.endsWith('),\n') &&
      tail.trimStart().startsWith(call + '("') &&
      tail
        .trimEnd()
        .split('\n')
        .every(l => /^ +\w+[.(]/.test(l) && !/[{};#]/.test(l)) &&
      !edit.includes(tail.trim())
    )
      return { index, code: edit + tail, rule: 'guard extension' };
    const binding = tail.match(/^ +\\\((\w+)\)\n$/)?.[1];
    const before = part.pieces[index];
    if (
      binding &&
      /^ +[\w.-]+ \{[^{}\n]+\}\n$/.test(base) &&
      edit.trimStart().startsWith('.') &&
      edit.trimEnd().endsWith('}') &&
      !/(?:"""|[\\<>]|url\s*\(|@import)/i.test(edit) &&
      before.includes('let ' + binding + ' = ') &&
      before.lastIndexOf('"""') > before.indexOf('let ' + binding + ' = ') &&
      part.pieces[index + 1].trimStart().startsWith('</style>')
    )
      return { index, code: edit + tail, rule: 'style insertion' };
  }
}

export async function planSections(requests, parts, dir, signal) {
  const plans = [];
  for (const file of requests) {
    const part = parts.get(file.path);
    const slots = file.slots.filter(s => !s.linkedFunction);
    if (!slots.length) continue;
    const edits = file.path.endsWith('.py')
      ? await python({ sections: slots, sources: part.inputs.map(x => x.toString()) }, dir, signal)
      : slots.map(slot => appended(slot, part)).filter(Boolean);
    const fixed = edits.filter(e => safePayload(e.code));
    if (!fixed.length) continue;
    file.slots = file.slots.filter(s => !fixed.some(e => e.index === s.index));
    plans.push({ key: file.key, path: file.path, fixed });
  }
  return plans;
}

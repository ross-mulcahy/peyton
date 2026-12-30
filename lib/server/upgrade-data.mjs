import { isDeepStrictEqual as equal } from 'node:util';

function openingMetadata(field, oldValue, value) {
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(oldValue)) return false;
  if (/^(?:opens|openCount|launchCount)$/.test(field)) return oldValue >= 0 && value === oldValue + 1;
  return (
    /^(?:lastOpened|lastOpenedAt|lastVisit|lastVisitedAt)$/.test(field) &&
    value >= oldValue &&
    Math.abs(Date.now() - value) < 60000
  );
}

export function occurrences(value, wanted) {
  return value && typeof value === 'object'
    ? Object.values(value).reduce((n, child) => n + occurrences(child, wanted), 0)
    : Number(value === wanted);
}

// Resolve the clicked row independently of what the candidate proposes to
// change. A repeated title alone cannot distinguish different private notes.
export function matchesItem(value, edit, id = undefined) {
  if (!edit.item) return false;
  if (edit.id !== null && edit.id !== String(id ?? value?.id ?? '')) return false;
  const fields = value && typeof value === 'object' ? Object.values(value) : [value];
  const visible = fields.filter(f => f != null && typeof f !== 'object').map(f => String(f).trim());
  return (
    (edit.id !== null || edit.item.words.length > 0) &&
    edit.item.canonicalWords.every(word => visible.includes(word)) &&
    edit.item.checks.every(check => fields.includes(check))
  );
}

function targetItem(data, edit) {
  const matches = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) if (matchesItem(item, edit)) matches.push(item);
    }
    Object.values(value).forEach(visit);
  }
  visit(data);
  return matches.length === 1 ? matches[0] : undefined;
}

// Existing keys keep their meaning. A disappearing field may move to one
// unambiguous new key in the same object. A value from a different row or
// a duplicated value elsewhere in the tree can never compensate for a loss.
export function preservesUpgrade(before, after, phase, edit = undefined) {
  const opening = phase !== 'save';
  const renames = new Map();
  let edits = 0;
  const target = edit?.record ? before : edit?.item ? targetItem(before, edit) : undefined;
  if (edit?.item && target === undefined) return false;
  // A single completion control must not change another boolean on
  // the same reminder, even if a filter hides it after the write.
  const completion =
    edit?.kind === 'tick' && edit.item?.checks.length === 1
      ? ['done', 'completed', 'finished'].find(key => typeof target?.[key] === 'boolean')
      : undefined;
  function compare(old, next, path, parent = undefined) {
    if (equal(old, next)) return true;
    if (!old || typeof old !== 'object') {
      return (
        !opening &&
        edit &&
        !['add', 'remove'].includes(edit.kind) &&
        (!edit.item || parent === target || old === target) &&
        old === edit.before &&
        next === edit.after &&
        ++edits === 1
      );
    }
    if (!next || typeof next !== 'object' || Array.isArray(old) !== Array.isArray(next)) return false;
    if (Array.isArray(old)) {
      if (!opening && edit?.kind === 'remove' && next.length === old.length - 1) {
        const index = old.indexOf(target);
        return index >= 0 && equal(old.toSpliced(index, 1), next) && ++edits === 1;
      }
      if (!opening && (!edit || edit.kind === 'add') && next.length === old.length + 1) {
        // An add may insert anywhere. Every prior item, including hidden
        // fields and duplicate entries, must still be identical and ordered.
        let i = 0;
        for (const item of next) {
          if (i < old.length && equal(old[i], item)) i++;
          else if (++edits > 1 || (edit && !occurrences(item, edit.after))) return false;
        }
        return i === old.length;
      }
      return old.length === next.length && old.every((item, i) => compare(item, next[i], path + '[]', old));
    }
    if (old === target && completion && next[completion] !== edit.after) return false;
    const missing = Object.keys(old).filter(key => !Object.hasOwn(next, key));
    const extra = Object.keys(next).filter(key => !Object.hasOwn(old, key));
    if (missing.length && phase !== 'convert') return false;
    if (extra.length && (phase === 'reopen' || phase === 'save')) return false;
    for (const key of Object.keys(old)) {
      const field = path + '/' + JSON.stringify(key);
      let target = key;
      if (!Object.hasOwn(next, key)) {
        const choices = extra.filter(candidate => equal(old[key], next[candidate]));
        // A collection rename can also contain a field rename.
        if (choices.length === 1) target = choices[0];
        else if (!choices.length && missing.length === 1 && extra.length === 1) target = extra[0];
        else return false;
        extra.splice(extra.indexOf(target), 1);
      }
      if (phase === 'convert') {
        if (renames.has(field) && renames.get(field) !== target) return false;
        renames.set(field, target);
      }
      if (opening && !path && key === target && openingMetadata(key, old[key], next[key])) continue;
      if (!compare(old[key], next[target], field, old)) return false;
    }
    return true;
  }
  return !!compare(before, after, '') && (!edit || edits === 1);
}

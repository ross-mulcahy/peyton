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

// Existing keys keep their meaning. A disappearing field may move to one
// unambiguous new key in the same object. A value from a different row or
// a duplicated value elsewhere in the tree can never compensate for a loss.
export function preservesUpgrade(before, after, phase, edit = undefined) {
  const opening = phase !== 'save';
  const renames = new Map();
  let edits = 0;
  function compare(old, next, path) {
    if (equal(old, next)) return true;
    if (!old || typeof old !== 'object') {
      return !opening && edit && old === edit.before && next === edit.after && ++edits === 1;
    }
    if (!next || typeof next !== 'object' || Array.isArray(old) !== Array.isArray(next)) return false;
    if (Array.isArray(old)) {
      if (!opening && next.length === old.length + 1) {
        // An add may insert anywhere. Every prior item, including hidden
        // fields and duplicate entries, must still be identical and ordered.
        let i = 0;
        for (const item of next) if (i < old.length && equal(old[i], item)) i++;
        return i === old.length;
      }
      return old.length === next.length && old.every((item, i) => compare(item, next[i], path + '[]'));
    }
    const missing = Object.keys(old).filter(key => !Object.hasOwn(next, key));
    const extra = Object.keys(next).filter(key => !Object.hasOwn(old, key));
    if (missing.length && phase !== 'convert') return false;
    if (extra.length && (phase === 'reopen' || (phase === 'save' && path.includes('[]')))) return false;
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
      if (!compare(old[key], next[target], field)) return false;
    }
    return true;
  }
  return !!compare(before, after, '') && (!edit || edits === 1);
}

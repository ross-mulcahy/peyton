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

// Only the title of the single new entry can supply formatting evidence.
// An unrelated note containing the input cannot cover a changed title.
export function addedItem(item, edit, source) {
  const field = ['title', 'name', 'label', 'text', 'task', 'reminder'].find(key => typeof item?.[key] === 'string');
  const stored = field ? item[field] : item;
  if (typeof stored !== 'string') return !!occurrences(item, edit.after);
  return edit.checkTitle ? edit.checkTitle(stored, source, field) : stored === edit.after;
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

// A duplicate needs a complete, independently observed mapping for this
// collection. Recheck every row against the snapshot before each write.
function positions(edit, collection) {
  if (!edit.order || edit.order.length !== edit.items?.length || !edit.order[edit.row]) return;
  const rows = new Map();
  for (const [index, source] of edit.order.entries()) {
    if (source.collection !== collection || rows.has(source.key)) return;
    rows.set(source.key, index);
  }
  return rows;
}

function atPosition(edit, index, value) {
  const item = edit.items?.[index];
  return item && matchesItem(value, { item, id: null });
}

// A list can mix state and records. One match in the proposed destination
// alone cannot identify the clicked row if another row looks identical.
function uniqueRow(edit) {
  return !edit.items?.some(
    (item, index) =>
      index !== edit.row && equal(item.canonicalWords, edit.item.canonicalWords) && equal(item.checks, edit.item.checks)
  );
}

// Use the same unambiguous collection keys for the marked read and for
// the independent check against the untouched state at write time.
export function visitLists(value, visit, path = []) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) visit(value, JSON.stringify(path));
  for (const [key, child] of Object.entries(value)) visitLists(child, visit, [...path, key]);
}

function targetItem(data, edit) {
  const visible = edit.item.words.length ? { ...edit, id: null } : edit;
  const matches = [];
  visitLists(data, (list, collection) => {
    for (const item of list) if (matchesItem(item, visible)) matches.push({ item, list, collection });
  });
  if (!matches.length) return;
  const { item, list, collection } = matches[0];
  if (matches.length === 1) return uniqueRow(edit) && matchesItem(item, edit) ? item : undefined;
  const rows = positions(edit, collection);
  if (
    list.length !== rows?.size ||
    !matches.every(match => match.list === list) ||
    !list.every((value, index) => atPosition(edit, rows.get(index), value))
  )
    return;
  const target = list[edit.order[edit.row].key];
  return matchesItem(target, edit) ? target : undefined;
}

// Stream the records against the observed id-to-row mapping. Do not retain
// the contents of a potentially large collection just to count matches.
export function targetsRecord(rows, edit, bucket, id) {
  const visible = edit.item.words.length ? { ...edit, id: null } : edit;
  const mapping = positions(edit, Buffer.from(bucket, 'hex').toString('utf8'));
  let matches = 0,
    index = 0,
    ordered = !!mapping;
  for (const row of rows) {
    const data = JSON.parse(Buffer.from(row.payload, 'base64').toString('utf8'));
    const key = Buffer.from(row.item_id, 'hex').toString('utf8');
    if (matchesItem(data, visible, key)) {
      if (row.bucket !== bucket) return false;
      matches++;
    }
    if (row.bucket === bucket) {
      const position = mapping?.get(key);
      ordered &&= atPosition(edit, position, data) && (key === id) === (position === edit.row);
      index++;
    }
  }
  return matches === 1 ? uniqueRow(edit) : matches > 1 && ordered && index === edit.items?.length;
}

// Existing keys keep their meaning. A disappearing field may move to one
// unambiguous new key in the same object. A value from a different row or
// a duplicated value elsewhere in the tree can never compensate for a loss.
export function preservesUpgrade(before, after, phase, edit = undefined, source = '') {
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
          else if (++edits > 1 || (edit && !addedItem(item, edit, path))) return false;
        }
        return i === old.length;
      }
      // Conversion checks a uniform schema across rows. A formatted
      // insertion must agree on the specific parent list and record.
      return (
        old.length === next.length &&
        old.every((item, i) => compare(item, next[i], path + (opening ? '[]' : '[' + i + ']'), old))
      );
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
  return !!compare(before, after, opening ? '' : source) && (!edit || edits === 1);
}

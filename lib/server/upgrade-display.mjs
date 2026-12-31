import { isDeepStrictEqual as equal } from 'node:util';

export const visibleCount = rows => rows.reduce((total, row) => total + row.words.length, 0);
const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

function dayKey(word) {
  const day = days.indexOf(word?.toLowerCase());
  if (day >= 0) return day;
  if (/^\d{4}-\d\d-\d\d$/.test(word) && Number.isFinite(Date.parse(word))) return Date.parse(word);
}

function column(row, date) {
  if (!date) return row.title >= 0 ? row.title : row.words.length === 1 ? 0 : -1;
  if (row.due >= 0) return row.due;
  const dates = row.words.filter(word => dayKey(word) !== undefined);
  return dates.length === 1 ? row.words.indexOf(dates[0]) : -1;
}

const intent = (brief = '') => {
  // A request to leave the underlying data alone is compatible with a
  // change to its presentation. Only set aside a complete safeguard or
  // an unrelated reason. Keep ambiguous and negated display rules blocked.
  const text = brief
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/\s+/g, ' ')
    .replace(
      /\b((?:do not|don't|never) (?:delete|remove|erase|lose)|without (?:deleting|removing|erasing|losing)) ([^.,;!?]+)/g,
      (phrase, action, object) => {
        let target = object.trim().replace(/ please$/, '');
        // Removing something from a list may refer to its visibility.
        // Deleting it from storage is a separate, unambiguous safeguard.
        target = target.replace(/ from (?:my |our |the )?(?:saved )?(?:storage|database)$/, '');
        if (/\b(?:delet|eras)/.test(action)) target = target.replace(/ from (?:my |our |the )?(?:saved )?list$/, '');
        return /^(?:them|anything|any of them|(?:any |the |my |our )?(?:saved |finished |completed |done |checked |pending |unfinished )?(?:data|items?|reminders?|tasks?|to-?dos?|records?|notes?|entries|ones?))$/.test(
          target
        )
          ? ''
          : phrase;
      }
    )
    .replace(/\bso (?:that )?(?:i|we|you|they) (?:do not|don't|won't) ([^.,;!?]+)/g, (reason, rest) =>
      /\b(?:see|hide|show|display|filter|sort|order|reorder|reverse|change|format|keep|remove|delete|only|without|except|but|and|or)\b/.test(
        rest
      )
        ? reason
        : ''
    );
  return /\b(?:not|never|no|without|avoid|except|stop|cannot|[a-z]+n't)\b/.test(text) ? '' : text;
};

function filterRule(brief) {
  const hide = /\b(?:hide|collapse|filter out)\b/.test(brief);
  const only = /\b(?:show only|only show|active only)\b/.test(brief);
  if (hide === only) return null;
  const week = only && /\bthis week\b/.test(brief);
  const finished = /\b(?:done|finished|complete|completed|checked)\b/.test(brief);
  const open = /\b(?:unfinished|incomplete|active|pending|unchecked|outstanding)\b/.test(brief);
  if (Number(week) + Number(finished) + Number(open) !== 1) return null;
  return week ? 'week' : finished === hide;
}

export function hidesAfterTick(brief, checked) {
  return typeof checked === 'boolean' && filterRule(intent(brief)) === checked;
}

// A subsequence is insufficient. Verify both the removed rows and all the
// retained rows against the requested predicate, preserving their order.
function filtered(rows, next, brief) {
  const rule = filterRule(brief);
  if (rule === null) return false;
  const kept = [],
    removed = [];
  let uncertain = false;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  for (const row of rows) {
    if (!row.item) {
      kept.push(row);
      continue;
    }
    if (!row.words.length) return false;
    let keep;
    if (rule === 'week') {
      const due = row.words[column(row, true)];
      if (dayKey(due) === undefined) return false;
      if (days.includes(due.toLowerCase())) {
        // A weekday without a calendar date needs the owner's judgement.
        uncertain = true;
        keep = equal(next[kept.length], row);
      } else {
        const date = new Date(due + 'T00:00:00');
        keep = date >= start && date < end;
      }
    } else {
      const checked = row.checks.length === 1 ? row.checks[0] : null;
      if (checked !== null && row.done !== null && checked !== row.done) return false;
      const done = row.done ?? checked;
      if (typeof done !== 'boolean') return false;
      keep = done !== rule;
    }
    (keep ? kept : removed).push(row);
  }
  return removed.length && equal(kept, next) && { kind: 'filter', removed, uncertain };
}

function ordered(rows, next, brief) {
  if (!/\b(?:sort|reorder|reverse)\b/.test(brief)) return false;
  const items = rows.filter(row => row.item);
  if (items.some(row => !row.words.length)) return false;
  const descending = /\b(?:descending|z(?: to |[-–])a|latest first|newest first|reverse)\b/.test(brief);
  const ascending = /\b(?:ascending|a(?: to |[-–])z|earliest first|oldest first)\b/.test(brief);
  const date = /\b(?:due|dates?|days?|chronological\w*)\b/.test(brief);
  const title = /\b(?:titles?|name|alphabetic\w*)\b/.test(brief) || /\b[az](?: to |[-–])[az]\b/.test(brief);
  if ((date && title) || (ascending && descending)) return false;
  if (!date && !title) {
    if (!/\breverse\b/.test(brief)) return false;
    items.reverse();
  } else {
    const key = row => {
      const word = row.words[column(row, date)];
      return date ? dayKey(word) : word;
    };
    if (items.some(row => key(row) === undefined)) return false;
    items.sort((a, b) => {
      const left = key(a),
        right = key(b);
      return (descending ? -1 : 1) * (date ? left - right : left.localeCompare(right, 'en', { sensitivity: 'base' }));
    });
  }
  let index = 0;
  return (
    equal(
      rows.map(row => (row.item ? items[index++] : row)),
      next
    ) && { kind: 'order' }
  );
}

function formatted(rows, next, brief) {
  const date = /\b(?:due|dates?|days?|weekdays?)\b/.test(brief);
  const title = /\b(?:titles?|names?)\b/.test(brief);
  const upper = /\b(?:capitals|uppercase|upper case|all caps)\b/.test(brief);
  const lower = /\b(?:lowercase|lower case)\b/.test(brief);
  const short = /\b(?:shorten|abbreviat\w*|date wording|date format|format (?:the )?(?:dates?|days?))\b/.test(brief);
  if (rows.length !== next.length || (title && (date || short)) || Number(upper) + Number(lower) + Number(short) !== 1)
    return false;
  const grouped = rows.some(row => row.item);
  let changed = false;
  for (const [i, row] of rows.entries()) {
    const candidate = next[i];
    if (
      row.item !== candidate.item ||
      row.controls !== candidate.controls ||
      !equal(row.canonicalWords, candidate.canonicalWords)
    )
      return false;
    if (!row.item && grouped) {
      if (!equal(row.words, candidate.words)) return false;
      continue;
    }
    const field = column(row, date || short);
    if (field < 0) return false;
    const word = row.words[field];
    if (short && !days.includes(word.toLowerCase())) return false;
    const wanted = upper ? word.toUpperCase() : lower ? word.toLowerCase() : word.slice(0, 3);
    if (!equal(row.words.with(field, wanted), candidate.words)) return false;
    changed ||= word !== wanted;
  }
  return changed && { kind: 'format' };
}

// The return value is durable. The second channel is local to the private
// comparison, with no free text from the page, app errors or hidden fields.
export function compareDisplay(before, after, options) {
  if (!after) return false;
  let match;
  if (!before) {
    if (!visibleCount(after.rows)) return false;
    match = { kind: 'baseline' };
  } else {
    if (equal(before.rows, after.rows) && (before.rows.length || !before.hasContent || before.screen === after.screen))
      return true;
    const brief = intent(options?.brief);
    match =
      filtered(before.rows, after.rows, brief) ||
      ordered(before.rows, after.rows, brief) ||
      formatted(before.rows, after.rows, brief);
    if (!match) return false;
  }
  // An unchanged status can repeat the last saved item. Verify it above,
  // but do not count it as an extra row in either version of the list.
  const grouped = before && (before.rows.some(row => row.item) || after.rows.some(row => row.item));
  const lines = rows =>
    rows.filter(row => row.words.length && (!grouped || row.item)).map(({ words, checks }) => ({ words, checks }));
  const comparison = {
    before: before ? lines(before.rows) : null,
    after: lines(after.rows),
    removed: lines(match.removed ?? [])
  };
  options?.onComparison?.(comparison);
  return {
    kind: match.kind,
    before: before ? visibleCount(comparison.before) : null,
    after: visibleCount(comparison.after),
    ...(match.uncertain ? { uncertain: true } : {})
  };
}

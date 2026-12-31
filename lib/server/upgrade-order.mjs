import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { visitLists } from './upgrade-data.mjs';

const fields = ['title', 'name', 'label', 'text', 'task', 'reminder'];
const items = view => view?.rows?.filter(row => row.item);
const title = row => row.canonicalWords[row.title] ?? (row.canonicalWords.length === 1 ? row.canonicalWords[0] : null);

// Two fresh, read-only renders trace each visible label to a storage
// location. Reverse the marker ranks to catch lists sorted by label.
// Neither the app's claimed ids nor any proposed write supply evidence.
export async function proveOrder(initial, probe) {
  const rows = items(initial);
  const labels = rows.map(title).filter(Boolean);
  if (new Set(labels).size === labels.length) return;
  const ranks = new Map();
  async function render(reverse) {
    const salt = randomBytes(8).toString('hex');
    const markers = new Map();
    function mark(value, collection, key) {
      const field = fields.find(name => value?.[name] != null);
      if (!field || typeof value[field] !== 'string') return;
      const original = value[field].trim();
      if (!original) return;
      const identity = JSON.stringify([collection, key]);
      if (!ranks.has(identity)) ranks.set(identity, ranks.size);
      const rank = ranks.get(identity);
      const marker = original + ' ' + salt + String(reverse ? 999999 - rank : rank).padStart(6, '0');
      markers.set(marker, { original, collection, key });
      value[field] = marker;
    }
    const view = await probe((path, payload) => {
      const copy = structuredClone(payload);
      if (path === '/api/state')
        visitLists(copy.data, (list, collection) => list.forEach((row, i) => mark(row, collection, i)));
      else if (path.startsWith('/api/records/')) {
        const bucket = path.split('/')[3];
        for (const row of copy.items ?? [copy]) if (!row.archived) mark(row.data, bucket, row.id);
      }
      return copy;
    });
    const marked = items(view);
    if (marked?.length !== rows.length) return null;
    const order = [];
    for (const [index, row] of marked.entries()) {
      const marker = title(row);
      const source = markers.get(marker);
      markers.delete(marker);
      const before = rows[index];
      if (
        !source ||
        (index && source.collection !== order[0].collection) ||
        !equal(
          before.canonicalWords,
          row.canonicalWords.map(word => (word === marker ? source.original : word))
        ) ||
        !equal(before.checks, row.checks) ||
        !equal(before.selections, row.selections)
      )
        return null;
      order.push({ collection: source.collection, key: source.key });
    }
    return order;
  }
  const order = await render(false);
  return order && equal(order, await render(true)) ? order : null;
}

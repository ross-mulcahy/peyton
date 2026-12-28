import { aliasInspector } from './hosted-aliases.mjs';

const nonempty = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length;
const invalid = () => {
  throw Error('Use declared, non-aliased text fields referencing declared collections.');
};

export function validateReferences(collections, aliases, references) {
  if (!nonempty(references)) invalid();
  for (const [collection, links] of Object.entries(references)) {
    if (!Object.hasOwn(collections, collection) || !nonempty(links)) invalid();
    const pairs = aliases[collection] ?? {};
    for (const [field, target] of Object.entries(links)) {
      if (
        !Object.hasOwn(collections[collection], field) ||
        collections[collection][field] !== '' ||
        Object.hasOwn(pairs, field) ||
        Object.values(pairs).includes(field) ||
        typeof target !== 'string' ||
        !Object.hasOwn(collections, target)
      )
        invalid();
    }
  }
  return references;
}

export function preserveReferences(previous, next) {
  for (const [collection, links] of Object.entries(previous)) {
    for (const [key, target] of Object.entries(links)) {
      if (next[collection]?.[key] !== target) throw Error('Preserve every inherited record reference and its target.');
    }
  }
}

const hex = text => Buffer.from(text).toString('hex');

// Index target IDs before checking any source. References may point ahead
// of their slot and archived targets are permanent history. At most one
// key per site record stays in memory. Payloads never enter the index.
export function recordInspector(schema) {
  const alias = aliasInspector(schema);
  const links = new Map();
  const targets = new Set();
  for (const [collection, fields] of Object.entries(schema.references)) {
    links.set(hex(collection), Object.entries(fields));
    for (const target of Object.values(fields)) targets.add(hex(target));
  }
  if (!links.size && !alias) return;
  const keys = new Set();
  const index = row => {
    if (targets.has(row.bucket)) keys.add(row.bucket + '/' + row.item_id);
  };
  return {
    index: links.size ? index : null,
    check(row) {
      alias?.(row);
      const fields = links.get(row.bucket);
      if (!fields) return;
      try {
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(row.payload, 'base64')));
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error();
        for (const [field, target] of fields) {
          if (!Object.hasOwn(data, field) || data[field] === '') continue;
          const id = data[field];
          if (
            typeof id !== 'string' ||
            !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
            !keys.has(hex(target) + '/' + hex(id))
          )
            throw Error();
        }
      } catch {
        throw Error('Existing records contain an invalid or missing record reference.');
      }
    }
  };
}

// A destination is a reversible view of one stored key, never a second
// independent slot. No implicit matches, chains, fan-out or arbitrary code.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requireAlias = valid => {
  if (!valid) throw Error('Use disjoint pairs of declared fields in each alias collection.');
};

export function validateAliases(fields, aliases) {
  requireAlias(object(aliases) && Object.keys(aliases).length);
  for (const [collection, pairs] of Object.entries(aliases)) {
    requireAlias(Object.hasOwn(fields, collection) && object(pairs) && Object.keys(pairs).length);
    const used = new Set();
    for (const pair of Object.entries(pairs)) {
      for (const name of pair) {
        requireAlias(typeof name === 'string' && Object.hasOwn(fields[collection], name) && !used.has(name));
        used.add(name);
      }
    }
  }
  return aliases;
}

export function checkEvolution(prior, next) {
  for (const [collection, pairs] of Object.entries(prior.aliases)) {
    for (const [to, from] of Object.entries(pairs)) {
      if (next.aliases[collection]?.[to] !== from) throw Error('Preserve every inherited record alias.');
    }
  }
  for (const [collection, pairs] of Object.entries(next.aliases)) {
    for (const [to, from] of Object.entries(pairs)) {
      const fields = prior.collections[collection] ?? {};
      if (!Object.hasOwn(fields, from) || (Object.hasOwn(fields, to) && prior.aliases[collection]?.[to] !== from))
        throw Error('An alias needs a declared source and a fresh destination.');
    }
  }
}

// Rollback can leave more history than is visible in the current manifest.
// A historical destination can never be reused as an independent key.
export function mergeAliases(known, next, fields) {
  const aliases = { ...known.aliases };
  for (const [collection, values] of Object.entries(next.collections)) {
    const incoming = next.aliases[collection] ?? {};
    const previous = known.aliases[collection] ?? {};
    for (const name of Object.keys(values)) {
      if (
        previous[name] !== incoming[name] &&
        (previous[name] || Object.hasOwn(known.collections[collection] ?? {}, name))
      )
        throw Error('Preserve historical record aliases.');
    }
    if (next.aliases[collection]) aliases[collection] = { ...previous, ...incoming };
  }
  return Object.keys(aliases).length ? validateAliases(fields, aliases) : {};
}

// Only defaults correspond to defaults. A type change is legal precisely
// when both the forward and reverse conversions preserve the value.
function convert(value, source, target) {
  if (typeof value !== typeof source) return;
  if (typeof source === typeof target) return value;
  if (value === source) return target;
  if (typeof target === 'boolean') return value === 1 || value === 'true' ? true : undefined;
  if (typeof source === 'boolean') return typeof target === 'string' ? 'true' : 1;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || !n || String(n) !== String(value)) return;
  return typeof target === 'string' ? String(n) : n;
}

export function aliasContract(fields, aliases) {
  if (!aliases) return;
  const pairs = Object.entries(aliases);
  return {
    project(data) {
      for (const [to, from] of pairs) {
        const original = Object.hasOwn(data, from) ? data[from] : fields[from];
        const converted = convert(original, fields[from], fields[to]);
        if (converted === undefined || Object.hasOwn(data, to)) throw Error('Record migration conflict.');
        data[from] = original;
        data[to] = converted;
      }
    },
    normalize(next, prior, revision) {
      for (const [to, from] of pairs) {
        const original = Object.hasOwn(prior, from) ? prior[from] : fields[from];
        if (Object.hasOwn(prior, to)) return false;
        const old = Object.hasOwn(next, from) ? next[from] : original;
        if (convert(old, fields[from], fields[to]) === undefined) return false;
        if (Object.hasOwn(next, to)) {
          const value = convert(next[to], fields[to], fields[from]);
          if (value === undefined) return false;
          // A read-modify-write client may spread both keys and change only
          // the one it understands. Compare against the exact prior revision.
          if (Object.hasOwn(next, from) && old !== value && (!revision || (old !== original && value !== original)))
            return false;
          next[from] = old === original ? value : old;
          delete next[to];
        }
      }
      return true;
    }
  };
}

// Read every matching row including archived records. A destination that is
// already present as an undeclared key must not be overwritten. Projected
// defaults are lazy, so validation never writes records or bumps revisions.
export function aliasInspector(schema) {
  if (!Object.keys(schema.aliases).length) return;
  const entries = new Map(
    Object.entries(schema.aliases).map(([collection, aliases]) => [
      Buffer.from(collection).toString('hex'),
      aliasContract(schema.collections[collection], aliases)
    ])
  );
  return row => {
    const contract = entries.get(row.bucket);
    if (!contract) return;
    try {
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(row.payload, 'base64')));
      if (!object(data)) throw Error();
      contract.project(data);
    } catch {
      throw Error('Existing records conflict with a destination or cannot be converted losslessly.');
    }
  };
}

import { aliasContract, aliasInspector, checkEvolution, mergeAliases, validateAliases } from './hosted-aliases.mjs';
import { tokenizer } from 'acorn';
import { join } from 'node:path';
import { lstat } from 'node:fs/promises';
import { scanFolder, treeFingerprint } from './ticket-workspace.mjs';

// A managed app can describe additional optional values, never SQL or code.
// Names are ordinary record keys. No property paths or inferred renames.
export const recordManifest = '/peyton.records.json';
const path = 'web' + recordManifest;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safe = name => name !== 'prototype' && !Object.hasOwn(Object.prototype, name);

function validate(collections) {
  const invalid = () => {
    throw Error(
      'Use 1–16 SQL collections and 1–16 simple camelCase fields each (64 total), with empty string, false or zero defaults.'
    );
  };
  if (!object(collections) || !Object.keys(collections).length || Object.keys(collections).length > 16) invalid();
  let total = 0;
  for (const [collection, fields] of Object.entries(collections)) {
    if (
      !/^[a-z][a-z0-9_-]{0,31}$/.test(collection) ||
      !safe(collection) ||
      !object(fields) ||
      !Object.keys(fields).length ||
      Object.keys(fields).length > 16
    )
      invalid();
    for (const [field, value] of Object.entries(fields)) {
      if (++total > 64 || !/^[a-z][A-Za-z0-9]{0,31}$/.test(field) || !safe(field) || !['', false, 0].includes(value))
        invalid();
    }
  }
  return collections;
}

function schema(bytes) {
  if (!bytes) return { collections: {}, aliases: {} };
  let input;
  if (bytes.length <= 4096) {
    try {
      input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {}
  }
  if (!object(input) || ![1, 2].includes(input.version) || Object.keys(input).length !== input.version + 1)
    throw Error('Use web/peyton.records.json up to 4 KiB with version 1 and collections, or version 2 with aliases.');
  const collections = validate(input.collections);
  const aliases = input.version === 2 ? validateAliases(collections, input.aliases) : {};
  return { collections, aliases };
}

export function recordFields(bytes) {
  return schema(bytes).collections;
}

function contract(defaults, retained, collection) {
  if (!Object.hasOwn(retained.collections, collection)) return {};
  const values = retained.collections[collection];
  return {
    defaults: defaults[collection],
    retained: values,
    aliases: aliasContract(values, retained.aliases[collection])
  };
}

export function previewContract(bytes) {
  const source = schema(bytes);
  return collection => contract(source.collections, source, collection);
}

function extend(prior, next, additive) {
  const merged = { ...next };
  for (const [collection, fields] of Object.entries(prior)) {
    for (const [key, value] of Object.entries(fields)) {
      if (next[collection]?.[key] !== value && (additive || Object.hasOwn(next[collection] ?? {}, key)))
        throw Error('Preserve every inherited collection, field and default in web/peyton.records.json.');
    }
    merged[collection] = { ...fields, ...next[collection] };
  }
  return Object.keys(merged).length ? validate(merged) : {};
}

// Capture only when a declaration exists. The final tree can contain
// contributions from several independently verified tickets.
async function snapshot(root, hash) {
  const capture = new Map();
  if (treeFingerprint(await scanFolder(root, { goal: true, capture })) !== hash)
    throw Error('Record migration source changed.');
  return capture;
}
async function declared(root) {
  return lstat(join(root, path)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

// This is a coordination check. The ordinary browser, regression and review
// gates still have to establish that the edited paths actually work.
function coordinated(prior, next, before, after) {
  const added = Object.entries(next).flatMap(([collection, fields]) =>
    Object.keys(fields).filter(key => !Object.hasOwn(prior[collection] ?? {}, key))
  );
  if (!added.length) return '';
  const client = new Set(added),
    tests = new Set(added);
  for (const [name, bytes] of after) {
    const web = name.startsWith('web/') && /\.(?:m?js|html)$/.test(name);
    if (!web && !/(?:^|\/)(?:test\/.*|test|.*[.-]test|test[.-].*)\.[cm]?js$/.test(name)) continue;
    const pending = web ? client : tests;
    if (!pending.size || bytes.length > 512 * 1024) continue;
    const changed = !before.get(name)?.equals(bytes);
    const observe = value => {
      if (typeof value !== 'string') return;
      if ((value === 'peyton.records.json' || value.endsWith(recordManifest)) && (web || changed)) pending.clear();
      if (changed) pending.delete(value);
    };
    const source = bytes.toString('utf8');
    if (name.endsWith('.html')) {
      for (const token of source.replace(/<!--[\s\S]*?-->/g, '').matchAll(/[A-Za-z][A-Za-z0-9]*/g)) observe(token[0]);
    } else {
      try {
        for (const token of tokenizer(source, { ecmaVersion: 'latest', sourceType: 'module' }))
          if ('value' in token) observe(token.value);
      } catch {
        // An unreadable source cannot supply additional references.
      }
    }
  }
  return client.size || tests.size
    ? 'Reference every new record field in the web client and a changed Node test, or read peyton.records.json dynamically. Exercise old data and a save round trip.'
    : '';
}

export async function checkRecordFields(project, stage, expected) {
  try {
    const parent = project.previousProjectId && (project.projectFolder ?? project.path);
    if (!(await declared(stage)) && !(parent && (await declared(parent)))) return '';
    const after = await snapshot(stage, expected);
    const next = schema(after.get(path));
    const before = parent ? await snapshot(parent, project.initialTree) : new Map();
    const prior = schema(before.get(path));
    extend(prior.collections, next.collections, true);
    if (parent) checkEvolution(prior, next);
    return project.goalRuntime === 'python' ? '' : coordinated(prior.collections, next.collections, before, after);
  } catch (error) {
    return error.code ? 'Cannot verify web/peyton.records.json.' : error.message;
  }
}

// The ledger lives with release pointers even for PostgreSQL sites. Deployment
// commits it with the switch. Rollback restores the old defaults, but forgets
// no fields, so edits from older clients cannot erase newer data.
function declaredSchema(release) {
  const entry = release?.files.get(recordManifest);
  return schema(entry && Buffer.from(entry[1], 'base64'));
}

export function inspectRelease(release) {
  return aliasInspector(declaredSchema(release));
}

export function fieldRegistry(db, postgres) {
  db.exec('CREATE TABLE IF NOT EXISTS record_fields (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS record_aliases (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)');
  const read = db.prepare(
    'SELECT data, (SELECT data FROM record_aliases WHERE id=1) AS aliases FROM record_fields WHERE id=1'
  );
  const write = db.prepare('INSERT OR REPLACE INTO record_fields(id,data) VALUES(1,?)');
  const remember = db.prepare('INSERT OR REPLACE INTO record_aliases(id,data) VALUES(1,?)');
  const known = row => {
    const collections = row ? validate(JSON.parse(row.data)) : {};
    const aliases = row?.aliases ? validateAliases(collections, JSON.parse(row.aliases)) : {};
    return { collections, aliases };
  };
  return {
    register(current, candidate) {
      const next = declaredSchema(candidate);
      const prior = declaredSchema(current);
      extend(prior.collections, next.collections, true);
      if (current) checkEvolution(prior, next);
      const saved = known(read.get());
      const merged = extend(saved.collections, next.collections, false);
      const aliases = mergeAliases(saved, next, merged);
      if (Object.keys(merged).length) write.run(JSON.stringify(merged));
      if (Object.keys(aliases).length) remember.run(JSON.stringify(aliases));
    },
    contract(release) {
      const defaults = declaredSchema(release).collections;
      return collection => {
        const row = read.get();
        const fields = contract(defaults, known(row), collection);
        // Close the SQLite read/modify/write race with an alias deployment
        // in another process. PG already serializes on the identity row.
        if (postgres) return fields;
        return {
          ...fields,
          mutate(statement) {
            db.exec('BEGIN IMMEDIATE');
            try {
              const now = read.get();
              if (now?.data !== row?.data || now?.aliases !== row?.aliases) throw Error('Record schema changed.');
              statement.run();
              db.exec('COMMIT');
            } catch (error) {
              db.exec('ROLLBACK');
              throw error;
            }
          }
        };
      };
    },
    status() {
      const saved = known(read.get());
      const fields = Object.values(saved.collections);
      const aliases = Object.values(saved.aliases).reduce((n, f) => n + Object.keys(f).length, 0);
      return fields.length
        ? {
            recordFields: {
              version: aliases ? 2 : 1,
              collections: fields.length,
              fields: fields.reduce((n, f) => n + Object.keys(f).length, 0),
              ...(aliases ? { aliases } : {})
            }
          }
        : {};
    }
  };
}

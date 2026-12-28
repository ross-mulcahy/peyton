import { randomUUID } from 'node:crypto';
import { aliasContract } from './hosted-aliases.mjs';
import { declaredSchema } from './hosted-fields.mjs';

const check = ok => {
  if (!ok) throw Error('Backfill inventory or release changed. Recheck site status.');
};
const idle = { phase: 'idle', scanned: 0, total: 0, updated: 0 };

// Only the source key of an alias is ever persisted. Old releases and
// current editors continue to share that key throughout the migration.
function plan(release) {
  const { collections, aliases } = declaredSchema(release);
  const buckets = new Map(),
    fields = {};
  for (const [name, defaults] of Object.entries(collections)) {
    const pairs = aliases[name];
    const keys = Object.keys(defaults).filter(key => !Object.hasOwn(pairs ?? {}, key));
    fields[name] = keys;
    buckets.set(Buffer.from(name).toString('hex'), { keys, defaults, projection: aliasContract(defaults, pairs) });
  }
  return { fields: JSON.stringify(fields), buckets };
}

function materialize(row, contract) {
  const bytes = Buffer.from(row.payload, 'base64');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const data = JSON.parse(raw);
  // Accept only the canonical encoding produced by the record handler.
  // Never "fix" a malformed payload, duplicate key or imprecise number.
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    JSON.stringify(data) !== raw ||
    bytes.toString('base64') !== row.payload ||
    bytes.length > 8192
  )
    throw Error();
  contract.projection?.project({ ...data });
  let changed = false;
  for (const key of contract.keys) {
    if (!Object.hasOwn(data, key)) {
      data[key] = contract.defaults[key];
      changed = true;
    } else if (typeof data[key] !== typeof contract.defaults[key]) throw Error();
  }
  if (!changed) return;
  const next = Buffer.from(JSON.stringify(data));
  if (next.length > 8192) throw Error();
  return next.toString('base64');
}

// Plan the whole page before writing even its first row. Both backends
// re-read the current values under the same writer lock as user edits.
function page(progress, rows, buckets, size) {
  const { phase, scanned, total, updated } = progress;
  check(rows.length === Math.min(size, total - scanned));
  const edits = [];
  let cursor = scanned;
  for (const row of rows) {
    check(row.slot === cursor++);
    const contract = buckets.get(row.bucket);
    if (!contract) continue;
    try {
      const payload = materialize(row, contract);
      if (payload && phase === 'apply') edits.push({ slot: row.slot, payload });
    } catch {
      return { edits: [], next: { phase, scanned, total, updated, blockedSlot: row.slot } };
    }
  }
  if (cursor === total && phase === 'preflight' && total)
    return { edits, next: { phase: 'apply', scanned: 0, total, updated: 0 } };
  return {
    edits,
    next: { phase: cursor === total ? 'complete' : phase, scanned: cursor, total, updated: updated + edits.length }
  };
}

export function recordBackfill(db, pg, owner, capacity, current, same) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS record_backfill (id INTEGER PRIMARY KEY CHECK(id=1), release TEXT NOT NULL, token TEXT NOT NULL, fields TEXT NOT NULL, data TEXT NOT NULL)'
  );
  const read = db.prepare('SELECT * FROM record_backfill WHERE id=1');
  const create = db.prepare('INSERT INTO record_backfill VALUES(1,?,?,?,?)');
  const update = db.prepare('UPDATE record_backfill SET data=? WHERE id=1 AND token=? AND data=?');
  const state = row => {
    const saved = JSON.parse(row.data);
    const { phase, total, scanned, updated, blockedSlot } = saved;
    check(
      ['preflight', 'apply', 'complete'].includes(phase) &&
        [total, scanned, updated].every(n => Number.isSafeInteger(n) && n >= 0) &&
        total <= capacity &&
        scanned <= total &&
        updated <= scanned &&
        (phase === 'complete' ? scanned === total : scanned < total || !total) &&
        (phase !== 'preflight' || !updated) &&
        (blockedSlot === undefined ||
          (Number.isSafeInteger(blockedSlot) && blockedSlot >= scanned && blockedSlot < total))
    );
    return { phase, total, scanned, updated, ...(blockedSlot === undefined ? {} : { blockedSlot }) };
  };
  const display = row => {
    const value = state(row);
    return {
      release: row.release,
      ...value,
      ...(value.blockedSlot === undefined ? {} : { phase: 'blocked', resume: value.phase })
    };
  };
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      same();
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function advance(size = 64, expected = null) {
    if (!Number.isSafeInteger(size) || size < 1 || size > 64) throw Error('Use a batch of 1–64 records.');
    same();
    const release = current();
    if (expected && expected !== release.hash) return idle;
    const { fields, buckets } = plan(release);
    if (!buckets.size) return idle;
    const complete = read.get();
    if (complete?.release === release.hash && complete.fields === fields && state(complete).phase === 'complete')
      return display(complete);
    const active = () => check(current().hash === release.hash);
    const begin = total => {
      active();
      let row = read.get();
      if (!row) {
        check(Number.isSafeInteger(total) && total >= 0 && total <= capacity);
        create.run(
          release.hash,
          randomUUID(),
          fields,
          JSON.stringify({ phase: 'preflight', scanned: 0, total, updated: 0 })
        );
        row = read.get();
      }
      check(row.release === release.hash && fields === row.fields && state(row).total <= total);
      return row;
    };
    const prepare = (row, rows) => page(state(row), rows, buckets, size);
    const finish = (row, next) => {
      active();
      // A second timer may have already advanced this same page.
      if (next) update.run(JSON.stringify(next), row.token, row.data);
      const saved = read.get();
      check(saved?.token === row.token);
      return display(saved);
    };
    if (pg) {
      // Never hold the local SQLite lock across a network await. The
      // initial receipt installs default-on-write before releasing the PG
      // writer. Only advance after COMMIT. A crash in this gap reuses
      // the committed page receipt or rechecks a page that had no edits.
      const { row, next } = await pg.backfill(
        size,
        total => {
          const row = atomic(() => begin(total));
          return { row, progress: state(row) };
        },
        prepare
      );
      return atomic(() => finish(row, next));
    }
    return atomic(() => {
      const latest = db
        .prepare('SELECT slot FROM wp_peyton_records WHERE workspace=? ORDER BY slot DESC LIMIT 1')
        .get(owner);
      const row = begin((latest?.slot ?? -1) + 1);
      const progress = state(row);
      if (progress.phase === 'complete') return display(row);
      const rows = db
        .prepare(
          'SELECT slot,bucket,payload FROM wp_peyton_records WHERE workspace=? AND slot>=? AND slot<? ORDER BY slot LIMIT ?'
        )
        .all(owner, progress.scanned, progress.total, size);
      const { next, edits } = prepare(row, rows);
      const save = db.prepare('UPDATE wp_peyton_records SET payload=? WHERE workspace=? AND slot=?');
      for (const edit of edits) check(save.run(edit.payload, owner, edit.slot).changes === 1);
      return finish(row, next);
    });
  }
  return {
    advance,
    reset: () => db.exec('DELETE FROM record_backfill'),
    status() {
      const row = read.get();
      return row ? { backfill: display(row) } : {};
    }
  };
}

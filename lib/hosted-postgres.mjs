import { userInfo } from 'node:os';
import { cloudHandler } from './goal-cloud-api.mjs';

// Only product data leaves the site. Sign-in, grants and immutable web
// releases remain in the private SQLite control database.
const tables = {
  wp_peyton_owner: 'workspace,slot,revision,payload,prior_one,prior_two,prior_three,write_tag',
  wp_peyton_records: 'workspace,slot,bucket,item_id,revision,archived,payload,write_tag'
};

function adapter(client, local, installing = false) {
  return {
    async nextSlot(workspace) {
      const result = await client.query(
        'SELECT slot FROM wp_peyton_records WHERE workspace=$1 ORDER BY slot DESC LIMIT 1',
        [workspace]
      );
      return (result.rows[0]?.slot ?? -1) + 1;
    },
    prepare(sql) {
      if (/\bwp_peyton_(members|sessions)\b/.test(sql)) return local.prepare(sql);
      // The install probe creates the schema. Never silently recreate a
      // missing table in a previously commissioned database.
      if (!installing && sql.startsWith('CREATE TABLE IF NOT EXISTS ')) return { run: async () => ({ success: true }) };
      let i = 0;
      const text = sql
        .replaceAll('?', () => '$' + ++i)
        .replace(/^INSERT IGNORE (.*)$/s, 'INSERT $1 ON CONFLICT DO NOTHING');
      let args = [];
      const query = () => client.query(text, args);
      return {
        bind(...values) {
          args = values;
          return this;
        },
        first: async () => (await query()).rows[0] ?? null,
        all: async () => (await query()).rows,
        run: query
      };
    }
  };
}

// Fixed columns and bounded keyset pages keep both directions independent of
// table size. No database-supplied SQL or identifiers are executed.
async function copyRows(sqlite, client, owner, capacity, importing) {
  let records = 0;
  for (const [table, columns] of Object.entries(tables)) {
    const names = columns.split(',');
    const read = 'SELECT ' + columns + ' FROM ' + table + ' WHERE slot > ';
    const insert = 'INSERT INTO ' + table + ' (' + columns + ') VALUES ';
    const select = importing && sqlite.prepare(read + '? ORDER BY slot LIMIT 64');
    const write = !importing && sqlite.prepare(insert + '(' + names.map(() => '?').join(',') + ')');
    let cursor = -1;
    for (;;) {
      const rows = importing
        ? select.all(cursor)
        : (await client.query(read + '$1 ORDER BY slot LIMIT 64', [cursor])).rows;
      if (!rows.length) break;
      const values = [];
      const groups = [];
      for (const row of rows) {
        if (row.workspace !== owner || row.slot !== ++cursor || cursor >= (table === 'wp_peyton_owner' ? 1 : capacity))
          throw Error('Invalid product inventory.');
        if (importing) groups.push('(' + names.map(n => '$' + values.push(row[n])).join(',') + ')');
        else write.run(...names.map(n => row[n]));
      }
      if (importing) await client.query(insert + groups.join(','), values);
      if (table === 'wp_peyton_records') records += rows.length;
    }
    const count = 'SELECT COUNT(*) AS used FROM ' + table;
    if (
      [sqlite.prepare(count).get().used, Number((await client.query(count)).rows[0].used)].some(n => n !== cursor + 1)
    )
      throw Error('Product inventory mismatch.');
  }
  return records;
}

export function postgresStorage(database, owner, capacity, local, socket = '/var/run/postgresql') {
  if (!/^peyton_[a-z][a-z0-9_]{0,54}$/.test(database) || !socket.startsWith('/'))
    throw Error(
      'Choose a dedicated local database named peyton_ followed by lowercase letters, digits or underscores.'
    );
  let pool;
  const connect = async () => {
    const { Pool } = await import('pg');
    if (!pool) {
      pool = new Pool({
        host: socket,
        user: userInfo().username,
        database,
        port: 5432,
        ssl: false,
        password: () => {
          throw Error('Use local peer authentication.');
        },
        options: '-c search_path=pg_catalog,peyton',
        application_name: 'peyton',
        max: 4,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 10000,
        statement_timeout: 15000,
        idle_in_transaction_session_timeout: 30000
      });
      // pg rejects active queries on disconnect but a checked-out client
      // can also emit an error between statements. Keep the host alive and
      // discard broken connections without exposing server details or SQL.
      pool.on('connect', client => client.on('error', () => {}));
      pool.on('error', () => {});
    }
    return pool.connect();
  };
  async function transaction(mode, run) {
    let client;
    try {
      client = await connect();
      await client.query('BEGIN');
      if (mode === 'install') {
        await client.query('CREATE SCHEMA peyton');
        await client.query('REVOKE ALL ON SCHEMA peyton FROM PUBLIC');
        await client.query(
          'CREATE TABLE peyton.identity (id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,capacity INTEGER NOT NULL)'
        );
        await client.query('INSERT INTO peyton.identity VALUES (1,$1,$2)', [owner, capacity]);
      } else {
        // Serialize mutations across processes through the site identity row.
        // Reads can proceed in parallel. Bind even a site with no records.
        const match = await client.query(
          'SELECT id FROM peyton.identity WHERE id=1 AND owner=$1 AND capacity=$2 FOR ' +
            (mode === 'read' ? 'SHARE' : 'UPDATE'),
          [owner, capacity]
        );
        if (match.rowCount !== 1) throw Error();
        const receipt = await client.query('SELECT schema_version FROM peyton.wp_peyton_record_schema');
        if (receipt.rowCount !== 1 || receipt.rows[0].schema_version !== 1) throw Error();
      }
      const result = await run(client);
      const end = result instanceof Response && !result.ok ? 'ROLLBACK' : 'COMMIT';
      if ((await client.query(end)).command !== end) throw Error();
      client.release();
      return result;
    } catch {
      // Disconnecting aborts any uncommitted transaction, including DDL.
      client?.release(true);
      throw Error(
        mode === 'install'
          ? 'PostgreSQL import failed. Check peer access and use a fresh database.'
          : 'PostgreSQL storage unavailable or mismatched.'
      );
    }
  }
  return {
    async install(sqlite, key, origin) {
      return transaction('install', async client => {
        await client.query('SET LOCAL search_path=peyton');
        const probe = cloudHandler(adapter(client, local, true), '', owner, capacity);
        const response = await probe(new Request(origin + '/api/probe', { headers: { 'X-Workspace': key } }));
        if (!response.ok) throw Error();
        await client.query('CREATE INDEX record_page ON wp_peyton_records(workspace,bucket,archived,item_id)');
        return copyRows(sqlite, client, owner, capacity, true);
      });
    },
    api(hash, contract = null) {
      return async request =>
        transaction(
          request.method === 'GET' && new URL(request.url).pathname !== '/api/probe' ? 'read' : 'write',
          client => cloudHandler(adapter(client, local), hash, owner, capacity, contract)(request)
        );
    },
    backfill(size, begin, prepare) {
      return transaction('write', async client => {
        const {
          rows: [last]
        } = await client.query('SELECT slot FROM wp_peyton_records WHERE workspace=$1 ORDER BY slot DESC LIMIT 1', [
          owner
        ]);
        const { row, progress } = begin((last?.slot ?? -1) + 1);
        if (progress.phase === 'complete') return { row };
        // One small receipt per site closes the crash window between the
        // PostgreSQL commit and the local cursor update. No payloads or
        // record identifiers enter this receipt.
        if (progress.phase === 'apply') {
          if (!(await client.query("SELECT to_regclass('peyton.backfill_page') AS receipt")).rows[0].receipt)
            await client.query(
              'CREATE TABLE peyton.backfill_page(id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, offset_slot INTEGER NOT NULL, scanned INTEGER NOT NULL, changed INTEGER NOT NULL)'
            );
          const {
            rows: [done]
          } = await client.query(
            'SELECT scanned,changed FROM peyton.backfill_page WHERE id=1 AND token=$1 AND offset_slot=$2',
            [row.token, progress.scanned]
          );
          if (done) {
            const width = done.scanned - progress.scanned;
            if (width < 1 || width > 64 || done.scanned > progress.total || done.changed < 1 || done.changed > width)
              throw Error();
            return {
              row,
              next: {
                phase: done.scanned === progress.total ? 'complete' : 'apply',
                scanned: done.scanned,
                total: progress.total,
                updated: progress.updated + done.changed
              }
            };
          }
        }
        const { rows } = await client.query(
          'SELECT slot,bucket,payload FROM wp_peyton_records WHERE workspace=$1 AND slot>=$2 AND slot<$3 ORDER BY slot LIMIT $4',
          [owner, progress.scanned, progress.total, size]
        );
        const { edits, next } = prepare(row, rows);
        if (edits.length) {
          const result = await client.query(
            'UPDATE wp_peyton_records AS r SET payload=e.payload FROM unnest($2::integer[],$3::text[]) AS e(slot,payload) WHERE r.workspace=$1 AND r.slot=e.slot AND r.slot>=$4 AND r.slot<$5',
            [owner, edits.map(e => e.slot), edits.map(e => e.payload), progress.scanned, next.scanned]
          );
          if (result.rowCount !== edits.length) throw Error();
          await client.query(
            'INSERT INTO peyton.backfill_page(id,token,offset_slot,scanned,changed) VALUES(1,$1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET token=$1,offset_slot=$2,scanned=$3,changed=$4',
            [row.token, progress.scanned, next.scanned, edits.length]
          );
        }
        return { row, next };
      });
    },
    async verifyRecords(inspect, activate) {
      // No distributed write transaction is needed. This transaction only
      // pins a stable inventory while the local deployment commits.
      const result = await transaction('write', async client => {
        for (const index of inspect.index ? [true, false] : [false]) {
          let cursor = -1;
          for (;;) {
            const { rows } = await client.query(
              (index ? 'SELECT slot,bucket,item_id' : 'SELECT slot,bucket,payload') +
                ' FROM wp_peyton_records WHERE workspace=$1 AND slot>$2 ORDER BY slot LIMIT 64',
              [owner, cursor]
            );
            if (!rows.length) break;
            for (const row of rows) {
              if (row.slot !== ++cursor || cursor >= capacity) throw Error();
              try {
                if (index) inspect.index(row);
                else inspect.check(row);
              } catch (error) {
                return { error };
              }
            }
          }
        }
        try {
          return { release: activate() };
        } catch (error) {
          return { error };
        }
      });
      if (result.error) throw result.error;
      return result.release;
    },
    async used() {
      return transaction('read', async client => {
        const {
          rows: [row]
        } = await client.query(
          'SELECT COUNT(*) AS used, COALESCE(MAX(slot)+1,0) AS slots, MIN(slot) AS first, COUNT(*) FILTER (WHERE workspace<>$1) AS foreign_rows FROM wp_peyton_records',
          [owner]
        );
        if (
          Number(row.used) !== row.slots ||
          Number(row.first) !== 0 ||
          Number(row.foreign_rows) !== 0 ||
          row.slots > capacity
        )
          throw Error();
        return row.slots;
      });
    },
    exportTo(sqlite) {
      return transaction('read', client => copyRows(sqlite, client, owner, capacity, false));
    },
    close: () => pool?.end()
  };
}

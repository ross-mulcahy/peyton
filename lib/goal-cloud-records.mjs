// Included verbatim in the worker. The host authenticates the owner and
// supplies a workspace digest. Anonymous demos must never reach this store.
export function createRecordStore(database, capacity = 1024, contract = null) {
  if (!Number.isSafeInteger(capacity) || capacity < 1024 || capacity > 100000) throw Error('Invalid record limit');
  const maxBytes = 8192;
  const memory = database === null ? new Map() : null;
  let localCount = 0;
  const collectionPattern = /^[a-z][a-z0-9_-]{0,31}$/;
  const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
  const fields = 'item_id, revision, archived, payload, write_tag';
  const reply = (status, body) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  const reject = (status, error) => reply(status, { error });
  const conflict = () => reject(409, 'Revision conflict');
  const full = () => reject(507, 'Record capacity reached');
  const unavailable = () => reject(503, 'Storage unavailable');
  const ensure = value => {
    if (!value) throw new Error('Storage unavailable');
  };
  const run = async statement => ensure((await statement.run())?.success !== false);

  // Version 1 is additive to the original state-only schema. Never drop,
  // rename or truncate columns when rolling back to a previous worker.
  // Commit a receipt last so competing or interrupted DDL can be replayed.
  const receipt = async () => {
    const row = await database.prepare('SELECT MAX(schema_version) AS latest FROM wp_peyton_record_schema').first();
    ensure(row && (row.latest === null || Number(row.latest) === 1));
    return row.latest !== null;
  };
  async function checkColumns() {
    // An impossible slot tests the projection without retrieving owner data.
    ensure(
      !(await database
        .prepare('SELECT workspace, slot, bucket, ' + fields + ' FROM wp_peyton_records WHERE slot = -1 LIMIT 1')
        .first())
    );
  }
  async function migrate() {
    await run(
      database.prepare('CREATE TABLE IF NOT EXISTS wp_peyton_record_schema (schema_version INTEGER PRIMARY KEY)')
    );
    if (await receipt()) return;
    await run(
      database.prepare(`CREATE TABLE IF NOT EXISTS wp_peyton_records (
      workspace VARCHAR(64) NOT NULL,
      slot INTEGER NOT NULL,
      bucket VARCHAR(64) NOT NULL,
      item_id VARCHAR(128) NOT NULL,
      revision BIGINT NOT NULL,
      archived INTEGER NOT NULL,
      payload TEXT NOT NULL,
      write_tag VARCHAR(36) NOT NULL,
      PRIMARY KEY (workspace, slot),
      UNIQUE (workspace, bucket, item_id)
    )`)
    );
    await checkColumns();
    await run(database.prepare('INSERT IGNORE INTO wp_peyton_record_schema (schema_version) VALUES (1)'));
    ensure(await receipt());
  }
  let migration;
  let initialized = false;
  async function initialize() {
    if (memory) return;
    // Warm instances must also refuse newer or missing schema receipts.
    if (initialized) return ensure(await receipt());
    try {
      await (migration ??= migrate());
      initialized = true;
    } catch {
      migration = undefined;
      throw new Error('Storage unavailable');
    }
  }

  const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  async function proposal(request, archive) {
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return reject(415, 'Expected application/json');
    const large = () => reject(413, 'Record exceeds 8 KiB');
    if (Number(request.headers.get('Content-Length')) > maxBytes) return large();
    try {
      const reader = request.body.getReader();
      const bytes = new Uint8Array(maxBytes);
      let used = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.length > maxBytes - used) {
          reader.cancel().catch(() => {});
          return large();
        }
        bytes.set(value, used);
        used += value.length;
      }
      const input = JSON.parse(decode(bytes.subarray(0, used)), (_, value) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new Error();
        return value;
      });
      if (
        !object(input) ||
        Object.keys(input).length !== (archive ? 1 : 2) ||
        !Number.isSafeInteger(input.revision) ||
        input.revision < (archive ? 1 : 0) ||
        input.revision >= Number.MAX_SAFE_INTEGER ||
        (!archive && !object(input.data))
      )
        return reject(400, 'Invalid record');
      if (archive) return { revision: input.revision, payload: null };
      const content = new TextEncoder().encode(JSON.stringify(input.data));
      if (content.length > maxBytes) return large();
      return { revision: input.revision, payload: btoa(String.fromCharCode(...content)) };
    } catch {
      return reject(400, 'Invalid JSON');
    }
  }

  // Encode identifiers in hex so SQL collation of punctuation can't change
  // the keyset order between the memory preview and the deployed database.
  const key = value => Array.from(value, c => c.charCodeAt(0).toString(16)).join('');
  function rowValue(row, schema = undefined) {
    const id = row.item_id.replace(/../g, pair => String.fromCharCode(parseInt(pair, 16)));
    const revision = Number(row.revision);
    const archived = Number(row.archived);
    const data = JSON.parse(decode(Uint8Array.from(atob(row.payload), c => c.charCodeAt(0))));
    ensure(
      idPattern.test(id) &&
        key(id) === row.item_id &&
        Number.isSafeInteger(revision) &&
        revision > 0 &&
        (archived === 0 || archived === 1) &&
        object(data)
    );
    schema?.aliases?.project(data);
    const defaults = schema?.defaults;
    return { id, revision, data: defaults ? { ...defaults, ...data } : data, archived: archived === 1 };
  }
  async function usage(workspace) {
    if (memory) return memory.get(workspace)?.size ?? 0;
    const result = await database
      .prepare('SELECT COUNT(*) AS used FROM wp_peyton_records WHERE workspace = ?')
      .bind(workspace)
      .first();
    const used = Number(result?.used);
    ensure(Number.isInteger(used) && used >= 0 && used <= capacity);
    return used;
  }
  async function page(workspace, bucket, params, schema) {
    const count = params.get('limit') ?? '25';
    const archive = params.get('archived') ?? '0';
    if (
      params.size !== ['after', 'archived', 'limit'].filter(name => params.has(name)).length ||
      !/^[1-9][0-9]?$/.test(count) ||
      Number(count) > 50 ||
      !/^[01]$/.test(archive) ||
      (params.has('after') && !idPattern.test(params.get('after')))
    )
      return reject(400, 'Invalid page');
    const after = key(params.get('after') ?? '');
    const limit = Number(count);
    const archived = Number(archive);
    let rows;
    if (memory) {
      rows = Array.from(memory.get(workspace)?.values() ?? [])
        .filter(row => row.bucket === bucket && row.archived === archived && row.item_id > after)
        .sort((a, b) => (a.item_id < b.item_id ? -1 : 1))
        .slice(0, limit + 1);
    } else {
      const query = (cursor, size) =>
        database
          .prepare(
            'SELECT ' +
              fields +
              ` FROM wp_peyton_records
        WHERE workspace = ? AND bucket = ? AND archived = ? AND item_id > ? ORDER BY item_id LIMIT ?`
          )
          .bind(workspace, bucket, archived, cursor, size);
      const statement = query(after, limit + 1);
      if (typeof statement.all === 'function') {
        const result = await statement.all();
        rows = Array.isArray(result) ? result : result.results;
        ensure(result.success !== false && Array.isArray(rows) && rows.length <= limit + 1);
      } else {
        // Minimal adapters may expose only first() and run().
        rows = [];
        let cursor = after;
        while (rows.length <= limit) {
          const row = await query(cursor, 1).first();
          if (!row) break;
          ensure(row.item_id > cursor);
          cursor = row.item_id;
          rows.push(row);
        }
      }
    }
    const items = rows.slice(0, limit).map(row => rowValue(row, schema));
    return reply(200, { items, next: rows.length > limit ? items.at(-1).id : null });
  }

  async function record(workspace, bucket, id, input, authorize, fieldsForRecord) {
    const schema = fieldsForRecord;
    const mutate = schema?.mutate ?? run;
    const entry = bucket + '/' + id;
    const read = () =>
      database
        .prepare('SELECT ' + fields + ' FROM wp_peyton_records WHERE workspace = ? AND bucket = ? AND item_id = ?')
        .bind(workspace, bucket, id)
        .first();
    if (!input) {
      const row = memory ? memory.get(workspace)?.get(entry) : await read();
      return row ? reply(200, rowValue(row, schema)) : reject(404, 'Record not found');
    }
    const { revision } = input;
    let payload = input.payload;
    // Keep only declared additions on replacement PUTs. A client on an older
    // release may serialize just the fields it knows. The UPDATE still
    // compares the exact revision read here, including when restoring archives.
    const retained = fieldsForRecord?.retained;
    if (retained && payload !== null) {
      const current = revision > 0 && (memory ? memory.get(workspace)?.get(entry) : await read());
      if (revision > 0 && Number(current?.revision) !== revision) return conflict();
      const prior = current ? rowValue(current).data : {};
      const next = JSON.parse(decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0))));
      if (schema.aliases && !schema.aliases.normalize(next, prior, revision))
        return reject(400, 'Conflicting or invalid record alias');
      for (const [field, initial] of Object.entries(retained)) {
        if (Object.hasOwn(next, field)) {
          if (typeof next[field] !== typeof initial) return reject(400, 'Invalid record field type');
        } else if (Object.hasOwn(prior, field)) next[field] = prior[field];
        else if (schema.materialized?.includes(field)) next[field] = initial;
      }
      // Site record IDs never disappear, including after archive. Once
      // observed in this workspace the target remains safe to reference.
      for (const [field, target] of Object.entries(schema.references ?? {})) {
        const value = next[field];
        if (value === undefined || value === '') continue;
        if (typeof value !== 'string' || !idPattern.test(value)) return reject(400, 'Invalid record reference');
        const bucket = key(target),
          item = key(value);
        const exists = memory
          ? memory.get(workspace)?.has(bucket + '/' + item)
          : await database
              .prepare('SELECT item_id FROM wp_peyton_records WHERE workspace = ? AND bucket = ? AND item_id = ?')
              .bind(workspace, bucket, item)
              .first();
        if (!exists) return reject(400, 'Missing record reference');
      }
      const bytes = new TextEncoder().encode(JSON.stringify(next));
      if (bytes.length > maxBytes) return reject(413, 'Record exceeds 8 KiB');
      payload = btoa(String.fromCharCode(...bytes));
    }
    const archive = payload === null;
    const denied = () => reject(401, 'Authorization required');
    if (memory) {
      if (!(await authorize())) return denied();
      const rows = memory.get(workspace) ?? new Map();
      const current = rows.get(entry);
      if ((current?.revision ?? 0) !== revision || (archive && current?.archived)) return conflict();
      if (!current && rows.size >= capacity) return full();
      if (!current && (localCount >= 2048 || (!rows.size && memory.size >= 16))) return full();
      const row = {
        bucket,
        item_id: id,
        revision: revision + 1,
        archived: Number(archive),
        payload: payload ?? current.payload
      };
      rows.set(entry, row);
      if (!current) localCount++;
      memory.set(workspace, rows);
      return reply(200, rowValue(row, schema));
    }
    const tag = crypto.randomUUID();
    if (revision === 0) {
      // Slots are append-only, including archives. The two unique keys
      // serialize races for the same id and for the last available slot.
      for (let attempt = 0; attempt < 8; attempt++) {
        // The dedicated SQLite host indexes the append-only slot sequence.
        const slot = database.nextSlot ? await database.nextSlot(workspace) : await usage(workspace);
        ensure(Number.isSafeInteger(slot) && slot >= 0 && slot <= capacity);
        if (!(await authorize())) return denied();
        if (slot >= capacity) return (await read()) ? conflict() : full();
        await mutate(
          database
            .prepare(
              `INSERT IGNORE INTO wp_peyton_records
          (workspace, slot, bucket, item_id, revision, archived, payload, write_tag)
          VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
            )
            .bind(workspace, slot, bucket, id, database.initialRevision?.(workspace, bucket, id) ?? 1, payload, tag)
        );
        const row = await read();
        if (row) return row.write_tag === tag ? reply(200, rowValue(row, schema)) : conflict();
      }
      return unavailable();
    }
    const clause = ' WHERE workspace = ? AND bucket = ? AND item_id = ? AND revision = ?';
    if (!(await authorize())) return denied();
    await mutate(
      archive
        ? database
            .prepare(
              'UPDATE wp_peyton_records SET revision = revision + 1, archived = 1, write_tag = ?' +
                clause +
                ' AND archived = 0'
            )
            .bind(tag, workspace, bucket, id, revision)
        : database
            .prepare(
              'UPDATE wp_peyton_records SET revision = revision + 1, archived = 0, payload = ?, write_tag = ?' + clause
            )
            .bind(payload, tag, workspace, bucket, id, revision)
    );
    const row = await read();
    return row?.write_tag === tag && Number(row.revision) === revision + 1
      ? reply(200, rowValue(row, schema))
      : conflict();
  }

  async function handle(request, workspace, authorize = async () => true) {
    try {
      if (typeof workspace !== 'string' || !/^[0-9a-f]{64}$/.test(workspace)) return reject(401, 'Invalid workspace');
      const { pathname, searchParams } = new URL(request.url);
      const parts = pathname.split('/');
      const [, api, records, collection, id] = parts;
      if (
        api !== 'api' ||
        records !== 'records' ||
        parts.length > 5 ||
        (parts.length >= 4 && !collectionPattern.test(collection)) ||
        (parts.length === 5 && !idPattern.test(id))
      )
        return reject(404, 'Not found');
      const { method } = request;
      if (method !== 'GET' && (!id || (method !== 'PUT' && method !== 'DELETE')))
        return reject(405, 'Method not allowed');
      if (searchParams.size && (!collection || id)) return reject(400, 'Unexpected parameters');
      const input = method === 'GET' ? null : await proposal(request, method === 'DELETE');
      if (input instanceof Response) return input;
      await initialize();
      if (!collection) return reply(200, { schema: 1, used: await usage(workspace), capacity });
      const schema = contract?.(collection);
      if (!id) return await page(workspace, key(collection), searchParams, schema);
      return await record(workspace, key(collection), key(id), input, authorize, schema);
    } catch {
      return unavailable();
    }
  }
  handle.ready = async () => {
    try {
      await initialize();
      if (!memory) await checkColumns();
    } catch {
      throw new Error('Storage unavailable');
    }
    return 1;
  };
  return handle;
}

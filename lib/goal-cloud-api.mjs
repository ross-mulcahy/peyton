// Copied verbatim into the trusted worker entry point. Use only Web APIs.
// Every public demo has a fixed number of slots. A successful write renews
// its seven-day lease. Reading alone never prolongs data retention.
const capacity = 256;
const lifetime = 7 * 86400000;
const limit = 24 * 1024;
const createTable = `CREATE TABLE IF NOT EXISTS wp_peyton_state (
    slot INTEGER PRIMARY KEY,
    workspace VARCHAR(64) NOT NULL UNIQUE,
    revision BIGINT NOT NULL,
    payload TEXT NOT NULL,
    write_tag VARCHAR(36) NOT NULL,
    expires BIGINT NOT NULL
  )`;
// Find the lowest free slot. The unique slot key enforces the bound even
// when multiple worker instances choose the same vacancy concurrently.
const vacancy = `SELECT CASE WHEN MIN(s.slot) = 0
    THEN MIN(CASE WHEN t.slot IS NULL THEN s.slot + 1 END)
    ELSE 0 END AS vacancy
  FROM wp_peyton_state s LEFT JOIN wp_peyton_state t ON t.slot = s.slot + 1`;

function reply(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}
const reject = (status, error) => reply(status, { error });
const conflict = () => reject(409, 'Revision conflict');
const unavailable = () => reject(503, 'Storage unavailable');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const encode = value => new TextEncoder().encode(value);
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

async function proposal(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    return reject(415, 'Expected application/json');
  if (Number(request.headers.get('Content-Length')) > limit) return reject(413, 'State exceeds 24 KiB');
  try {
    const reader = request.body.getReader();
    const bytes = new Uint8Array(limit);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > limit - used) {
        reader.cancel().catch(() => {});
        return reject(413, 'State exceeds 24 KiB');
      }
      bytes.set(value, used);
      used += value.length;
    }
    const input = JSON.parse(decode(bytes.subarray(0, used)));
    if (
      object(input) &&
      Object.keys(input).length === 2 &&
      Number.isSafeInteger(input.revision) &&
      input.revision >= 0 &&
      input.revision < Number.MAX_SAFE_INTEGER &&
      object(input.data)
    ) {
      // ASCII payloads stay below the statement limit even when the JSON
      // contains many quotes, escapes, or multibyte characters.
      const content = encode(JSON.stringify(input.data));
      if (content.length > limit) return reject(413, 'State exceeds 24 KiB');
      return { revision: input.revision, payload: btoa(String.fromCharCode(...content)) };
    }
  } catch {}
  return reject(400, 'Expected a revision and a data object');
}

function state(row) {
  if (!row) return reply(200, { revision: 0, data: null });
  const revision = Number(row.revision);
  const data = JSON.parse(decode(Uint8Array.from(atob(row.payload), c => c.charCodeAt(0))));
  if (!object(data) || !Number.isSafeInteger(revision) || revision < 1) return unavailable();
  return reply(200, { revision, data });
}

export function cloudHandler(database, release) {
  const memory = database === null ? new Map() : null;
  let initialized = false;
  return async request => {
    try {
      const url = new URL(request.url);
      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) return reject(403, 'Cross-origin request rejected');
      if (url.pathname === '/api/health')
        return request.method === 'GET' ? reply(200, { release }) : reject(405, 'Method not allowed');
      if (url.pathname !== '/api/state') return reject(404, 'Not found');
      if (!['GET', 'PUT'].includes(request.method)) return reject(405, 'Method not allowed');
      const token = request.headers.get('X-Workspace');
      if (!token || !/^[a-f0-9]{64}$/.test(token)) return reject(401, 'Invalid workspace');
      const input = request.method === 'PUT' ? await proposal(request) : null;
      if (input instanceof Response) return input;
      // Do not store the bearer capability itself in a table or SQL bind.
      const digest = await crypto.subtle.digest('SHA-256', encode(token));
      const key = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
      const now = Date.now(),
        expires = now + lifetime;
      if (memory) {
        for (const [id, row] of memory) if (row.expires <= now) memory.delete(id);
        const row = memory.get(key);
        if (!input) return state(row);
        if (input.revision !== (row?.revision ?? 0)) return conflict();
        if (!row && memory.size >= capacity) return unavailable();
        const next = { revision: input.revision + 1, payload: input.payload, expires };
        memory.set(key, next);
        return state(next);
      }
      if (!initialized) {
        await database.prepare(createTable).run();
        initialized = true;
      }
      const read = () =>
        database
          .prepare('SELECT revision, payload, write_tag FROM wp_peyton_state WHERE workspace = ? AND expires > ?')
          .bind(key, now)
          .first();
      if (!input) return state(await read());
      const tag = crypto.randomUUID();
      if (input.revision === 0) {
        await database.prepare('DELETE FROM wp_peyton_state WHERE expires <= ?').bind(now).run();
        for (let attempt = 0; attempt < 4; attempt++) {
          const slot = Number((await database.prepare(vacancy).first())?.vacancy);
          if (!Number.isInteger(slot) || slot < 0 || slot >= capacity)
            return (await read()) ? conflict() : unavailable();
          await database
            .prepare(
              'INSERT IGNORE INTO wp_peyton_state (slot, workspace, revision, payload, write_tag, expires) VALUES (?, ?, 1, ?, ?, ?)'
            )
            .bind(slot, key, input.payload, tag, expires)
            .run();
          const row = await read();
          if (row) return row.write_tag === tag ? state(row) : conflict();
        }
        return unavailable();
      }
      // The revision predicate and write are a single statement. D1 adapters
      // need not expose affected-row counts, so verify our unique tag.
      await database
        .prepare(
          'UPDATE wp_peyton_state SET revision = revision + 1, payload = ?, write_tag = ?, expires = ? WHERE workspace = ? AND revision = ? AND expires > ?'
        )
        .bind(input.payload, tag, expires, key, input.revision, now)
        .run();
      const row = await read();
      return row?.write_tag === tag && Number(row.revision) === input.revision + 1 ? state(row) : conflict();
    } catch {
      return unavailable();
    }
  };
}

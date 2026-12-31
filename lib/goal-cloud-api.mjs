import { createMembers } from './goal-cloud-members.mjs';
import { createRecordStore } from './goal-cloud-records.mjs';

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
// The protected site owns exactly one persistent row. Separate tables
// keep the anonymous cleanup policy and release probes away from its data.
const createOwner = `CREATE TABLE IF NOT EXISTS wp_peyton_owner (
    slot INTEGER PRIMARY KEY,
    workspace VARCHAR(64) NOT NULL,
    revision BIGINT NOT NULL,
    payload TEXT NOT NULL,
    prior_one TEXT,
    prior_two TEXT,
    prior_three TEXT,
    write_tag VARCHAR(36) NOT NULL
  )`;
const createProbe = `CREATE TABLE IF NOT EXISTS wp_peyton_probe (
    slot INTEGER PRIMARY KEY,
    write_tag VARCHAR(36) NOT NULL
  )`;
const sessionSeconds = 30 * 86400;
const createSessions = `CREATE TABLE IF NOT EXISTS wp_peyton_sessions (
    slot INTEGER PRIMARY KEY,
    challenge VARCHAR(64) NOT NULL,
    valid_until BIGINT NOT NULL,
    session_hash VARCHAR(64) NOT NULL,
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
const capability = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
const secret = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async value => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encode(value))));

async function jsonInput(request) {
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
    return JSON.parse(decode(bytes.subarray(0, used)));
  } catch {
    return reject(400, 'Invalid JSON');
  }
}

async function proposal(request) {
  const input = await jsonInput(request);
  if (input instanceof Response) return input;
  try {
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

// Pending logins and active sessions share 16 slots. Issuing a code never
// disconnects the old session: redemption replaces it atomically, oldest first.
async function issueCode(database, owner) {
  const code = secret();
  const challenge = await sha256('code:' + owner + ':' + code);
  await database.prepare(createSessions).run();
  for (let attempt = 0; attempt < 4; attempt++) {
    const now = Date.now();
    const row = await database.prepare('SELECT COUNT(*) AS used FROM wp_peyton_sessions').first();
    const used = Number(row?.used);
    if (!Number.isInteger(used) || used < 0 || used > 16) return unavailable();
    if (used < 16) {
      await database
        .prepare(
          "INSERT IGNORE INTO wp_peyton_sessions (slot, challenge, valid_until, session_hash, expires) VALUES (?, ?, ?, '', 0)"
        )
        .bind(used, challenge, now + 60000)
        .run();
    } else {
      const slot = await database
        .prepare('SELECT slot, challenge FROM wp_peyton_sessions WHERE valid_until <= ? ORDER BY expires, slot LIMIT 1')
        .bind(now)
        .first();
      if (!slot) return reject(429, 'Too many pending sign-ins');
      await database
        .prepare(
          'UPDATE wp_peyton_sessions SET challenge = ?, valid_until = ? WHERE slot = ? AND challenge = ? AND valid_until <= ?'
        )
        .bind(challenge, now + 60000, slot.slot, slot.challenge, now)
        .run();
    }
    if (await database.prepare('SELECT slot FROM wp_peyton_sessions WHERE challenge = ?').bind(challenge).first())
      return reply(200, { code });
  }
  return unavailable();
}

async function hasSession(database, hash) {
  return database
    .prepare('SELECT slot FROM wp_peyton_sessions WHERE session_hash = ? AND expires > ?')
    .bind(hash, Date.now())
    .first();
}

async function unlock(database, owner, request, members) {
  const input = await jsonInput(request);
  if (input instanceof Response) return input;
  if (!object(input) || Object.keys(input).length !== 1 || !capability(input.code)) return reject(400, 'Invalid code');
  const challenge = await sha256('code:' + owner + ':' + input.code);
  const session = secret();
  const hash = await sha256('session:' + owner + ':' + session);
  await database.prepare(createSessions).run();
  const now = Date.now();
  // Only one caller can swap this code for its freshly generated session.
  await database
    .prepare(
      "UPDATE wp_peyton_sessions SET challenge = '', valid_until = 0, session_hash = ?, expires = ? WHERE challenge = ? AND valid_until > ?"
    )
    .bind(hash, now + sessionSeconds * 1000, challenge, now)
    .run();
  if (!(await hasSession(database, hash))) return members.unlock(input.code);
  const response = reply(200, { ok: true });
  response.headers.set(
    'Set-Cookie',
    '__Host-peyton=' + session + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + sessionSeconds
  );
  return response;
}

async function signedIn(database, owner, request) {
  const cookie = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map(s => s.trim())
    .filter(s => s.startsWith('__Host-peyton='));
  if (cookie.length !== 1) return false;
  const session = cookie[0].slice('__Host-peyton='.length);
  if (!capability(session)) return false;
  await database.prepare(createSessions).run();
  return hasSession(database, await sha256('session:' + owner + ':' + session));
}

function state(row) {
  if (!row) return reply(200, { revision: 0, data: null });
  const revision = Number(row.revision);
  const data = JSON.parse(decode(Uint8Array.from(atob(row.payload), c => c.charCodeAt(0))));
  if (!object(data) || !Number.isSafeInteger(revision) || revision < 1) return unavailable();
  return reply(200, { revision, data });
}

async function probe(database, release, key, records) {
  const owner = await database.prepare('SELECT workspace, revision FROM wp_peyton_owner WHERE slot = 0').first();
  if (owner && owner.workspace !== key) return unavailable();
  const revision = owner ? Number(owner.revision) : 0;
  if (!Number.isSafeInteger(revision) || revision < 0) return unavailable();
  const schema = await records.ready();
  await database.prepare(createProbe).run();
  const tag = crypto.randomUUID();
  await database.prepare('INSERT IGNORE INTO wp_peyton_probe (slot, write_tag) VALUES (0, ?)').bind(tag).run();
  await database.prepare('UPDATE wp_peyton_probe SET write_tag = ? WHERE slot = 0').bind(tag).run();
  const row = await database.prepare('SELECT write_tag FROM wp_peyton_probe WHERE slot = 0').first();
  return row?.write_tag === tag ? reply(200, { release, ok: true, schema, revision }) : unavailable();
}

async function ownerState(database, key, input, params) {
  if (params.size) {
    const raw = params.get('revision');
    const revision = Number(raw);
    if (input || params.size !== 1 || !raw || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(revision))
      return reject(400, 'Expected one positive revision');
    // Retrieve only the requested payload. Restoring it uses the usual
    // PUT against the current revision, never a rollback of the counter.
    const row = await database
      .prepare(
        `SELECT CASE revision - ?
        WHEN 0 THEN payload WHEN 1 THEN prior_one
        WHEN 2 THEN prior_two WHEN 3 THEN prior_three
        END AS payload FROM wp_peyton_owner WHERE slot = 0 AND workspace = ?`
      )
      .bind(revision, key)
      .first();
    return row?.payload ? state({ revision, payload: row.payload }) : reject(404, 'Revision unavailable');
  }
  const read = () =>
    database.prepare('SELECT workspace, revision, payload, write_tag FROM wp_peyton_owner WHERE slot = 0').first();
  if (!input) {
    const row = await read();
    return row && row.workspace !== key ? unavailable() : state(row);
  }
  const tag = crypto.randomUUID();
  const revision = input.revision === 0 ? (database.initialRevision?.(key) ?? 1) : input.revision + 1;
  if (input.revision === 0) {
    await database
      .prepare(
        'INSERT IGNORE INTO wp_peyton_owner (slot, workspace, revision, payload, write_tag) VALUES (0, ?, ?, ?, ?)'
      )
      .bind(key, revision, input.payload, tag)
      .run();
  } else {
    // Rotate oldest first for MySQL's left-to-right SET evaluation. All
    // history and current state change in the same conditional write.
    await database
      .prepare(
        `UPDATE wp_peyton_owner SET prior_three = prior_two, prior_two = prior_one, prior_one = payload,
        payload = ?, write_tag = ?, revision = revision + 1
        WHERE slot = 0 AND workspace = ? AND revision = ?`
      )
      .bind(input.payload, tag, key, input.revision)
      .run();
  }
  const row = await read();
  if (row && row.workspace !== key) return unavailable();
  return row?.write_tag === tag && Number(row.revision) === revision ? state(row) : conflict();
}

export function cloudHandler(database, release, ownerDigest = null, recordCapacity = 1024, contract = null) {
  const memory = database === null ? new Map() : null;
  const protectedSite = !memory && ownerDigest !== null;
  const members = protectedSite ? createMembers(database, ownerDigest) : null;
  const records = protectedSite || memory ? createRecordStore(database, recordCapacity, contract) : null;
  let initialized = false;
  return async request => {
    try {
      const url = new URL(request.url);
      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) return reject(403, 'Cross-origin request rejected');
      if (url.pathname === '/api/health')
        return request.method === 'GET' ? reply(200, { release }) : reject(405, 'Method not allowed');
      const probing = protectedSite && url.pathname === '/api/probe';
      const session = protectedSite && url.pathname === '/api/session';
      const unlocking = protectedSite && url.pathname === '/api/unlock';
      if (protectedSite && !capability(ownerDigest)) return reject(401, 'Invalid workspace');
      if (protectedSite && url.pathname === '/api/members') return await members.manage(request);
      if (session || unlocking) {
        if (request.method !== 'POST') return reject(405, 'Method not allowed');
        if (unlocking) {
          if (origin !== url.origin) return reject(403, 'Origin required');
          return await unlock(database, ownerDigest, request, members);
        }
        const token = request.headers.get('X-Workspace');
        if (!capability(token) || (await sha256(token)) !== ownerDigest) return reject(401, 'Invalid workspace');
        return await issueCode(database, ownerDigest);
      }
      const rows = records && (url.pathname === '/api/records' || url.pathname.startsWith('/api/records/'));
      const access = records && url.pathname === '/api/access';
      if (!probing && !access && !rows && url.pathname !== '/api/state') return reject(404, 'Not found');
      const write = request.method !== 'GET';
      if (write && (probing || access || !(request.method === 'PUT' || (rows && request.method === 'DELETE'))))
        return reject(405, 'Method not allowed');
      const token = request.headers.get('X-Workspace');
      // Keep bearer credentials out of SQL. A browser key never overrides a hosted role.
      let key = capability(token) ? await sha256(token) : null;
      let role = 'owner';
      if (protectedSite && key !== ownerDigest) {
        if (probing) return reject(401, 'Invalid workspace');
        if (!(await signedIn(database, ownerDigest, request))) {
          role = await members.role(request);
          if (!role) return reject(401, 'Invalid workspace');
        }
        if (write && (origin !== url.origin || role === 'viewer')) return reject(403, 'Write not permitted');
        key = ownerDigest;
      }
      if (!key) return reject(401, 'Invalid workspace');
      if (access) return reply(200, { role });
      const authorized = async () => role !== 'editor' || (await members.role(request)) === 'editor';
      if (rows) return await records(request, key, authorized);
      // Historical snapshots may contain previously removed information.
      if (role !== 'owner' && url.search) return reject(403, 'Only the owner can read earlier revisions');
      const input = request.method === 'PUT' ? await proposal(request) : null;
      if (input instanceof Response) return input;
      if (input && !(await authorized())) return reject(401, 'Session expired');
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
        await database.prepare(protectedSite ? createOwner : createTable).run();
        initialized = true;
      }
      if (protectedSite)
        return probing
          ? await probe(database, release, key, records)
          : await ownerState(database, key, input, url.searchParams);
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

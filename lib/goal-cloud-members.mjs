// Bundled verbatim with the trusted worker. One site has at most 16 named
// slots. A fresh ID on every replacement makes stale management actions safe.
const memberLimit = 16;
const memberSeconds = 30 * 86400;
const memberCookie = '__Host-peyton-member=';
const memberTable = `CREATE TABLE IF NOT EXISTS wp_peyton_members (
  slot INTEGER PRIMARY KEY,
  workspace VARCHAR(64) NOT NULL,
  member_id VARCHAR(36) NOT NULL UNIQUE,
  name64 VARCHAR(256) NOT NULL,
  member_role VARCHAR(6) NOT NULL,
  credential VARCHAR(64) NOT NULL UNIQUE,
  activated INTEGER NOT NULL,
  expires BIGINT NOT NULL
)`;
const memberVacancy = `SELECT CASE WHEN MIN(s.slot) = 0
    THEN MIN(CASE WHEN t.slot IS NULL THEN s.slot + 1 END)
    ELSE 0 END AS vacancy
  FROM wp_peyton_members s LEFT JOIN wp_peyton_members t ON t.slot = s.slot + 1`;

const memberHex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
const memberSecret = () => memberHex(crypto.getRandomValues(new Uint8Array(32)));
const memberHash = async text =>
  memberHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
const memberToken = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const memberRole = value => value === 'viewer' || value === 'editor';
const memberId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

function memberReply(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}
const memberError = (status, error) => memberReply(status, { error });
const memberUnavailable = () => memberError(503, 'Member storage unavailable');
const memberChanged = () => memberError(409, 'Member changed. Refresh the list.');
const invalidInvitation = () => memberError(401, 'Invalid or expired code');

async function memberInput(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    return memberError(415, 'Expected application/json');
  const bytes = new Uint8Array(1024);
  const oversized = () => memberError(413, 'Member request too large');
  if (Number(request.headers.get('Content-Length')) > bytes.length) return oversized();
  try {
    const reader = request.body.getReader();
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > bytes.length - used) {
        reader.cancel().catch(() => {});
        return oversized();
      }
      bytes.set(value, used);
      used += value.length;
    }
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const { action, id, role } = input;
      const fields = Object.keys(input).length;
      if (action === 'revoke' && fields === 2 && memberId(id)) return { action, id };
      const replacing = action === 'replace' && fields === 4 && memberId(id);
      if ((replacing || (action === 'invite' && fields === 3)) && memberRole(role) && typeof input.name === 'string') {
        const name = input.name.trim();
        if (name && name.length <= 64 && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(input.name))
          return { action, id, role, name };
      }
    }
  } catch {}
  return memberError(400, 'Invalid member request');
}

function memberDetails(row) {
  const name = new TextDecoder('utf-8', { fatal: true }).decode(
    Uint8Array.from(atob(row.name64), c => c.charCodeAt(0))
  );
  const expires = Number(row.expires);
  if (!memberId(row.member_id) || !memberRole(row.member_role) || ![0, 1].includes(Number(row.activated)))
    throw Error('Invalid member');
  return {
    id: row.member_id,
    name,
    role: row.member_role,
    status: expires <= Date.now() ? 'expired' : Number(row.activated) ? 'active' : 'invited',
    expiresAt: new Date(expires).toISOString()
  };
}

export function createMembers(database, ownerDigest) {
  const codeHash = code => memberHash('member-code:' + ownerDigest + ':' + code);
  const sessionHash = token => memberHash('member-session:' + ownerDigest + ':' + token);
  const first = (sql, ...args) =>
    database
      .prepare(sql)
      .bind(...args)
      .first();
  const run = (sql, ...args) =>
    database
      .prepare(sql)
      .bind(...args)
      .run();
  const byId = id => first('SELECT * FROM wp_peyton_members WHERE workspace = ? AND member_id = ?', ownerDigest, id);

  async function list() {
    const query =
      'SELECT slot, member_id, name64, member_role, activated, expires FROM wp_peyton_members WHERE workspace = ?';
    const statement = database.prepare(query + ' ORDER BY slot').bind(ownerDigest);
    const members = [];
    if (typeof statement.all === 'function') {
      const rows = await statement.all();
      for (const row of rows.results ?? rows) members.push(memberDetails(row));
    } else {
      // Some SQL adapters expose only first() and run().
      let slot = -1;
      while (members.length < memberLimit) {
        const row = await first(query + ' AND slot > ? ORDER BY slot LIMIT 1', ownerDigest, slot);
        if (!row) break;
        members.push(memberDetails(row));
        slot = row.slot;
      }
    }
    return memberReply(200, { members, limit: memberLimit });
  }

  async function invite(input) {
    const id = crypto.randomUUID();
    const code = memberSecret();
    const credential = await codeHash(code);
    const expires = Date.now() + 10 * 60000;
    const name64 = btoa(String.fromCharCode(...new TextEncoder().encode(input.name)));
    for (let attempt = 0; attempt < 4; attempt++) {
      if (input.action === 'replace') {
        await run(
          `UPDATE wp_peyton_members SET member_id = ?, name64 = ?, member_role = ?, credential = ?, activated = 0, expires = ?
             WHERE workspace = ? AND member_id = ?`,
          id,
          name64,
          input.role,
          credential,
          expires,
          ownerDigest,
          input.id
        );
      } else {
        const slot = Number((await database.prepare(memberVacancy).first())?.vacancy);
        if (!Number.isInteger(slot) || slot < 0) return memberUnavailable();
        if (slot >= memberLimit) return memberError(409, 'Member limit reached. Revoke or replace a member.');
        await run(
          `INSERT IGNORE INTO wp_peyton_members (slot, workspace, member_id, name64, member_role, credential, activated, expires)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          slot,
          ownerDigest,
          id,
          name64,
          input.role,
          credential,
          expires
        );
      }
      // Affected-row counts are optional. Confirm our grant before exposing the code.
      const saved = await byId(id);
      if (
        saved &&
        saved.credential === credential &&
        saved.name64 === name64 &&
        saved.member_role === input.role &&
        Number(saved.activated) === 0 &&
        Number(saved.expires) === expires &&
        expires > Date.now()
      )
        return memberReply(200, { member: memberDetails(saved), code });
      if (saved || input.action === 'replace') return memberChanged();
    }
    return memberUnavailable();
  }

  async function manage(request) {
    try {
      const url = new URL(request.url);
      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) return memberError(403, 'Cross-origin request rejected');
      if (url.pathname !== '/api/members' || url.search) return memberError(404, 'Not found');
      if (!['GET', 'POST'].includes(request.method)) return memberError(405, 'Method not allowed');
      const owner = request.headers.get('X-Workspace');
      if (!memberToken(ownerDigest) || !memberToken(owner) || (await memberHash(owner)) !== ownerDigest)
        return memberError(401, 'Owner access required');
      const input = request.method === 'POST' ? await memberInput(request) : null;
      if (input instanceof Response) return input;
      await database.prepare(memberTable).run();
      if (!input) return await list();
      if (input.action !== 'revoke') return await invite(input);
      if (!(await byId(input.id))) return memberChanged();
      await run('DELETE FROM wp_peyton_members WHERE workspace = ? AND member_id = ?', ownerDigest, input.id);
      if (await byId(input.id)) return memberUnavailable();
      return memberReply(200, { ok: true });
    } catch {
      return memberUnavailable();
    }
  }

  const active = hash =>
    first(
      'SELECT member_role FROM wp_peyton_members WHERE workspace = ? AND credential = ? AND activated = 1 AND expires > ?',
      ownerDigest,
      hash,
      Date.now()
    );

  // The host checks the same-origin unlock request before passing its code.
  async function unlock(code) {
    if (!memberToken(ownerDigest) || !memberToken(code)) return invalidInvitation();
    try {
      const session = memberSecret();
      const challenge = await codeHash(code);
      const hash = await sessionHash(session);
      await database.prepare(memberTable).run();
      const now = Date.now();
      // One conditional write replaces the invitation with a single session.
      await run(
        `UPDATE wp_peyton_members SET credential = ?, activated = 1, expires = ?
           WHERE workspace = ? AND credential = ? AND activated = 0 AND expires > ?`,
        hash,
        now + memberSeconds * 1000,
        ownerDigest,
        challenge,
        now
      );
      if (!memberRole((await active(hash))?.member_role)) return invalidInvitation();
      const response = memberReply(200, { ok: true });
      response.headers.set(
        'Set-Cookie',
        memberCookie + session + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + memberSeconds
      );
      return response;
    } catch {
      return memberUnavailable();
    }
  }

  async function role(request) {
    if (!memberToken(ownerDigest)) return null;
    const cookies = (request.headers.get('Cookie') ?? '')
      .split(';')
      .map(s => s.trim())
      .filter(s => s.startsWith(memberCookie));
    if (cookies.length !== 1) return null;
    const token = cookies[0].slice(memberCookie.length);
    if (!memberToken(token)) return null;
    try {
      await database.prepare(memberTable).run();
      const row = await active(await sessionHash(token));
      return memberRole(row?.member_role) ? row.member_role : null;
    } catch {
      return null;
    }
  }
  return { manage, unlock, role };
}

import { createHmac, randomBytes } from 'node:crypto';

// Storage failures can happen before the writer is authenticated. Do not
// credit an anonymous request or expired session as a real save attempt.
export async function verifiedWriter(release, origin, cookie) {
  if (!cookie) return false;
  try {
    const access = await release.handle(new Request(origin + '/api/access', { headers: { cookie } }));
    return access.ok && ['owner', 'editor'].includes((await access.json()).role);
  } catch {
    return false;
  }
}

// Never forward the oversized body.
export async function oversizedSave(site, observeSave, cookie) {
  try {
    const release = site.current();
    const observe = observeSave?.(release.hash, true);
    if (observe && (await verifiedWriter(release, site.origin, cookie))) observe(413);
  } catch {
    // The failed save must still return its original refusal.
  }
}

// Never retain a draft, session, record path or comparison key on disk.
// Only the local listener holds short-lived, keyed field and word markers.
// A different session, resource or unrelated success cannot clear a conflict.
export function privateResolutions() {
  const secret = randomBytes(32);
  const mark = value => createHmac('sha256', secret).update(JSON.stringify(value)).digest('base64url');
  const pending = new Map();
  function evidence(bytes) {
    const { revision, data } = JSON.parse(bytes.toString('utf8'));
    if (!Number.isSafeInteger(revision) || !data || typeof data !== 'object') return;
    const fields = new Map();
    let budget = 1024;
    function visit(value, path) {
      if (--budget < 0 || path.length > 32) throw Error();
      if (value && typeof value === 'object' && Object.keys(value).length) {
        for (const [k, v] of Object.entries(value)) visit(v, [...path, Array.isArray(value) ? Number(k) : k]);
        return;
      }
      // Exact values for structured fields. A merged note can contain each
      // version as a contiguous phrase in the same field.
      const words = typeof value === 'string' ? value.trim().split(/\s+/u) : [value];
      if ((budget -= words.length) < 0) throw Error();
      fields.set(mark(path), ':' + words.map(mark).join(':') + ':');
    }
    visit(data, []);
    return { revision, fields, identity: mark([revision, data]) };
  }
  const contains = (result, original) =>
    [...original.fields].every(([path, words]) => result.fields.get(path)?.includes(words));
  return (release, cookie, path, method, status, bytes) => {
    try {
      if (!cookie || (status !== 409 && (!pending.size || status !== 200))) return;
      const key = mark([release, cookie, path]);
      const now = Date.now();
      for (const [id, p] of pending) if (now - p.attempts[0] > 3600000) pending.delete(id);
      const prior = pending.get(key);
      if (method === 'PUT' && status === 409) {
        pending.delete(key);
        const draft = evidence(bytes);
        if (!draft) return;
        if (pending.size >= 64) pending.delete(pending.keys().next().value);
        // Only a retry of the identical draft and revision can be cleared
        // by the same merge. Keep the date of each counted attempt.
        const entry = prior?.draft.identity === draft.identity ? prior : { draft, attempts: [] };
        if (entry.attempts.length < 4096) entry.attempts.push(now);
        pending.set(key, entry);
      } else if (prior && status === 200) {
        if (method !== 'GET') pending.delete(key);
        const value = evidence(bytes);
        if (!value) return;
        if (method === 'GET' && value.revision > prior.draft.revision && !prior.read) prior.read = value;
        if (
          method === 'PUT' &&
          prior.read &&
          value.revision === prior.read.revision + 1 &&
          contains(value, prior.draft) &&
          contains(value, prior.read)
        )
          return prior.attempts;
      }
    } catch {
      // Ambiguous or unusually complex merges remain unconfirmed.
    }
  };
}

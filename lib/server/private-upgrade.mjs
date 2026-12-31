import { createHash, randomBytes } from 'node:crypto';
import { addedItem, matchesItem, occurrences, preservesUpgrade, targetsRecord } from './upgrade-data.mjs';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { hostedSqlite } from '../hosted-app.mjs';
import { cloudHandler } from '../goal-cloud-api.mjs';
import { previewContract, recordManifest } from '../hosted-fields.mjs';
import { fail } from '../store.mjs';

const origin = 'https://upgrade.invalid';
const retry = () =>
  Object.assign(fail('Peyton could not finish checking this update against the latest saved data.', 409), {
    retryDeployment: true
  });

// Keep the reason useful without ever reporting a field value, button
// label, page text or an exception from the app.
const checks = new Map([
  ['controls', 'checking all available actions'],
  ['add', 'adding an item'],
  ['edit', 'editing an item'],
  ['remove', 'removing an item'],
  ['cancel', 'cancelling a removal'],
  ['tick', 'changing a checkbox'],
  ['select', 'changing a selection'],
  ['keyboard', 'checking what happens when you press Enter'],
  ['ticks', 'making several changes to checkboxes'],
  ['tickAdd', 'making several changes in a row, including adding an item after changing a checkbox'],
  ['removeAdd', 'making several changes in a row, including adding an item after a removal'],
  ['mixed', 'making several changes in a row with Add, a checkbox and Remove'],
  ['repeat', 'making several changes in a row with Add'],
  ['view', 'using a display control']
]);

// Stream only current application rows into a fresh in-memory store. No
// credentials, release history, observations or old state revisions follow.
function visit(db, owner, onState = undefined, onRecord = undefined) {
  const digest = createHash('sha256');
  const state = db.prepare('SELECT revision,payload FROM wp_peyton_owner WHERE slot=0 AND workspace=?').get(owner);
  digest.update(JSON.stringify(state ?? null));
  if (state) onState?.(state);
  const rows = db.prepare(
    'SELECT slot,bucket,item_id,revision,archived,payload FROM wp_peyton_records WHERE workspace=? ORDER BY slot'
  );
  for (const row of rows.iterate(owner)) {
    digest.update(JSON.stringify(row));
    onRecord?.(row);
  }
  return digest.digest('hex');
}

// Account for at most one increment. The rest of the payload must still
// prove one insertion, or match the preceding add exactly on a second PUT.
const counters = ['adds', 'addCount'];
function withAddCount(before, after) {
  for (const key of counters) {
    const count = Object.hasOwn(before, key) ? before[key] : 0;
    if (Number.isSafeInteger(count) && count >= 0 && count < Number.MAX_SAFE_INTEGER && after[key] === count + 1)
      return { ...before, [key]: count + 1 };
  }
  return before;
}

async function disposable(copy, release, capacity) {
  const token = randomBytes(32).toString('hex');
  const workspace = createHash('sha256').update(token).digest('hex');
  const manifest = release.files.get(recordManifest);
  const api = cloudHandler(
    hostedSqlite(copy),
    release.hash,
    workspace,
    capacity,
    previewContract(manifest && Buffer.from(manifest[1], 'base64'))
  );
  const read = path => api(new Request(origin + path, { headers: { 'X-Workspace': token } }));
  if (!(await read('/api/probe')).ok) throw retry();
  const insertState = copy.prepare(
    "INSERT INTO wp_peyton_owner(slot,workspace,revision,payload,write_tag) VALUES(0,?,?,?,'')"
  );
  const insertRecord = copy.prepare(
    "INSERT INTO wp_peyton_records(workspace,slot,bucket,item_id,revision,archived,payload,write_tag) VALUES(?,?,?,?,?,?,?,'')"
  );
  const collections = new Set();
  let writes = 0;
  let pendingAdd;
  const view = {
    state: false,
    collections: [],
    // A rehearsal gets its own database, API and workspace key. It can
    // neither contaminate another trial nor observe a later live revision.
    async rehearse(run) {
      const branch = new DatabaseSync(':memory:');
      try {
        const trial = await disposable(branch, release, capacity);
        trial.capture(copy, workspace);
        return await run(trial.view);
      } finally {
        branch.close();
      }
    },
    async write(path, body, phase, edit, method = 'PUT', addCounter = false) {
      // Only the same host-side action can consume this proof, once.
      const stateAdd = phase === 'save' && edit?.kind === 'add' && path === '/api/state' && method === 'PUT';
      const precedingAdd = pendingAdd;
      pendingAdd = undefined;
      if (
        (addCounter && (!stateAdd || precedingAdd !== edit)) ||
        !copy.isOpen ||
        ++writes > 384 ||
        !/^\/api\/(?:state|records\/[a-z][a-z0-9_-]{0,31}\/[a-z0-9][a-z0-9_-]{0,63})$/.test(path) ||
        !body ||
        body.length > 24576
      )
        throw retry();
      const response = await read(path);
      const current =
        response.status === 404 && path.startsWith('/api/records/')
          ? { revision: 0, data: null }
          : await response.json();
      const next = JSON.parse(body.toString('utf8'));
      const archive = method === 'DELETE';
      if (current.archived || current.revision !== next.revision || (!archive && !next.data)) throw retry();
      if (phase === 'save') {
        if (!edit) throw retry();
        if (edit.item && path.startsWith('/api/records/')) {
          if (!matchesItem(current.data, edit, current.id)) throw retry();
          const bucket = Buffer.from(path.split('/')[3]).toString('hex');
          const rows = copy
            .prepare(
              'SELECT bucket,item_id,payload FROM wp_peyton_records WHERE workspace=? AND archived=0 ORDER BY bucket,item_id'
            )
            .iterate(workspace);
          if (!targetsRecord(rows, edit, bucket, current.id)) throw retry();
          edit = { ...edit, record: true };
        }
        if (edit.kind === 'edit' && !edit.item && occurrences(current.data, edit.before) !== 1) throw retry();
      }
      const before = current.data ?? {};
      const expected = stateAdd ? withAddCount(before, next.data) : before;
      if (addCounter) {
        if (expected === before || !isDeepStrictEqual(expected, next.data)) throw retry();
      } else if (archive) {
        if (phase !== 'save' || edit.kind !== 'remove' || !edit.record) throw retry();
      } else if (current.data) {
        if (!preservesUpgrade(expected, next.data, phase, phase === 'save' ? edit : undefined, path)) throw retry();
      } else {
        // Generated record ids can differ between trials. Keep the
        // collection and title field tied to the same input.
        const source = stateAdd ? path : path.slice(0, path.lastIndexOf('/'));
        if (phase !== 'save' || edit.kind !== 'add' || !addedItem(next.data, edit, source)) throw retry();
        // A records app may create its first state document during this add.
        if (
          stateAdd &&
          counters.some(key => typeof next.data[key] === 'number' && next.data[key] !== (expected[key] ?? 0))
        )
          throw retry();
      }
      copy.exec('PRAGMA query_only=OFF');
      try {
        const saved = await api(
          new Request(origin + path, {
            method,
            headers: { 'X-Workspace': token, 'Content-Type': 'application/json' },
            body
          })
        );
        if (!saved.ok) throw retry();
        const actual = await (await read(path)).json();
        if (
          !!actual.archived !== archive ||
          actual.revision !== next.revision + 1 ||
          !isDeepStrictEqual(actual.data, archive ? current.data : next.data)
        )
          throw retry();
        if (stateAdd && !addCounter && expected === before) pendingAdd = edit;
        return saved;
      } finally {
        copy.exec('PRAGMA query_only=ON');
      }
    },
    async handle(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      if (!copy.isOpen || url.origin !== origin || request.method !== 'GET') return new Response(null, { status: 403 });
      if (path === '/api/observations') return Response.json({ enabled: false });
      if (
        !(
          path === '/api/state' ||
          path === '/api/health' ||
          path === '/api/access' ||
          /^\/api\/records(?:\/[a-z0-9_-]+){0,2}$/.test(path)
        ) ||
        (url.search && !path.startsWith('/api/records/'))
      )
        return new Response(null, { status: 403 });
      return read(path + url.search);
    }
  };
  return {
    view,
    capture(db, owner) {
      const digest = visit(
        db,
        owner,
        state => {
          insertState.run(workspace, state.revision, state.payload);
          view.state = true;
        },
        row => {
          insertRecord.run(workspace, row.slot, row.bucket, row.item_id, row.revision, row.archived, row.payload);
          if (!row.archived) collections.add(Buffer.from(row.bucket, 'hex').toString('utf8'));
        }
      );
      view.collections = [...collections];
      copy.exec('PRAGMA query_only=ON');
      return digest;
    }
  };
}

// A successful read is valid only for the data we actually tried. The
// callback runs again under the release lock, even for an empty database.
export async function verifyPrivateUpgrade(
  { db, owner, release, capacity, previous },
  signal,
  inspect = undefined,
  options = undefined
) {
  let digest,
    review,
    check,
    compatible = false;
  try {
    signal.throwIfAborted();
    const copy = new DatabaseSync(':memory:');
    const prior = previous && !inspect ? new DatabaseSync(':memory:') : null;
    try {
      const { view, capture } = await disposable(copy, release, capacity);
      const original = prior && (await disposable(prior, previous, capacity));
      db.exec('BEGIN');
      try {
        digest = capture(db, owner);
        if (original && original.capture(db, owner) !== digest) throw retry();
      } finally {
        db.exec('ROLLBACK');
      }
      if (!view.state && !view.collections.length) compatible = true;
      else {
        const run = inspect ?? (await import('./upgrade-browser.mjs')).inspectUpgrade;
        let comparison;
        const result = await run(release, view, signal, original && { release: previous, snapshot: original.view }, {
          ...options,
          onComparison: value => (comparison = value),
          onHold: kind => (check = kind)
        });
        compatible = result === true;
        if (original && options?.scope && comparison && result && typeof result === 'object') {
          // Approval is valid only for this project, goal, reviewed tree,
          // releases, exact snapshot and actual comparison shown locally.
          const proposal = createHash('sha256')
            .update(JSON.stringify([options.scope, previous.hash, release.hash, digest, result, comparison]))
            .digest('hex');
          compatible = proposal === options.approved;
          if (!compatible) {
            review = { ...result, proposal };
            options.preview?.(proposal, comparison);
          }
        }
      }
    } finally {
      prior?.close();
      copy.close();
    }
    signal.throwIfAborted();
  } catch {
    // Candidate output and underlying database/browser errors are private.
    throw retry();
  }
  if (review)
    throw Object.assign(
      fail('Check how the update shows your saved items. The current version stays live until you decide.', 409),
      { displayReview: review }
    );
  if (!compatible && check === 'limit')
    throw fail(
      'Peyton could not verify your saved data because this list needs too many checks. The previous version is still available.',
      409
    );
  if (!compatible)
    throw fail(
      'Peyton could not verify that this update preserves your saved data when ' +
        (checks.get(check) ?? 'opening or saving') +
        '. The previous version is still available.',
      409
    );
  return () => {
    try {
      if (signal.aborted || digest !== visit(db, owner)) throw retry();
    } catch {
      throw retry();
    }
  };
}

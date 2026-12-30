import { createHash, randomBytes } from 'node:crypto';
import { matchesItem, occurrences, preservesUpgrade } from './upgrade-data.mjs';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { hostedSqlite } from '../hosted-app.mjs';
import { cloudHandler } from '../goal-cloud-api.mjs';
import { previewContract, recordManifest } from '../hosted-fields.mjs';
import { fail } from '../store.mjs';

const origin = 'https://upgrade.invalid';
const retry = () =>
  Object.assign(fail('Peyton will recheck the update against the latest saved data.', 409), { retryDeployment: true });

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
    async write(path, body, phase, edit, method = 'PUT') {
      if (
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
          let matched = 0;
          for (const row of copy
            .prepare('SELECT item_id,payload FROM wp_peyton_records WHERE workspace=? AND archived=0')
            .iterate(workspace)) {
            const data = JSON.parse(Buffer.from(row.payload, 'base64').toString('utf8'));
            const id = Buffer.from(row.item_id, 'hex').toString('utf8');
            if (matchesItem(data, edit, id)) matched++;
          }
          if (matched !== 1) throw retry();
          edit = { ...edit, record: true };
        }
        if (edit.kind === 'edit' && !edit.item && occurrences(current.data, edit.before) !== 1) throw retry();
      }
      if (archive) {
        if (phase !== 'save' || edit.kind !== 'remove' || !edit.record) throw retry();
      } else if (current.data) {
        if (!preservesUpgrade(current.data, next.data, phase, phase === 'save' ? edit : undefined)) throw retry();
      } else if (phase !== 'save' || edit.kind !== 'add' || !occurrences(next.data, edit.after)) throw retry();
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
          onComparison: value => (comparison = value)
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
  if (!compatible)
    throw fail(
      'Peyton could not verify that this update preserves your saved data when opening or saving. The previous version is still available.',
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

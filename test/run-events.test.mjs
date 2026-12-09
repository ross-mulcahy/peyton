import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createStore, runEventWindow } from '../lib/store.mjs';

async function dataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-run-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const event = (n, type = 'agent_message') => ({
  type,
  text: `event ${n}`,
  at: new Date(1e12 + n * 1000).toISOString()
});
const run = (id, extra = {}) => ({
  id,
  ticketId: 't1',
  type: 'execute',
  status: 'running',
  startedAt: '2026-12-09T10:00:00.000Z',
  endedAt: null,
  events: [],
  ...extra
});

test('run events are appended to their own table without rewriting the run row', async t => {
  const store = createStore(await dataDir(t));
  t.after(() => store.close());
  store.put('runs', run('r1'));
  const rowBefore = store.db.prepare('SELECT data FROM runs WHERE id=?').get('r1').data;
  for (let n = 0; n < 3; n++) store.appendRunEvent('r1', event(n));
  assert.equal(store.db.prepare('SELECT data FROM runs WHERE id=?').get('r1').data, rowBefore);
  assert.doesNotMatch(String(rowBefore), /"events"/);
  assert.deepEqual(
    store.get('runs', 'r1').events.map(e => e.text),
    ['event 0', 'event 1', 'event 2']
  );
  // Writing the run back (as callers do after store.get) neither drops nor duplicates events.
  store.put('runs', { ...store.get('runs', 'r1'), status: 'succeeded' });
  assert.equal(store.runEventCount('r1'), 3);
  assert.equal(store.get('runs', 'r1').status, 'succeeded');
});

test('readers get the latest event window; the table keeps every event', async t => {
  const store = createStore(await dataDir(t));
  t.after(() => store.close());
  store.put('runs', run('r1'));
  store.put('runs', run('r2', { ticketId: 't2' }));
  for (let n = 0; n < runEventWindow + 20; n++) store.appendRunEvent('r1', event(n));
  store.appendRunEvent('r2', event(0, 'usage'));
  assert.equal(store.runEventCount('r1'), runEventWindow + 20);
  const single = store.get('runs', 'r1').events;
  assert.equal(single.length, runEventWindow);
  assert.equal(single[0].text, 'event 20');
  assert.equal(single.at(-1).text, `event ${runEventWindow + 19}`);
  const listed = Object.fromEntries(store.all('runs').map(r => [r.id, r.events]));
  assert.deepEqual(listed.r1, single);
  assert.deepEqual(
    listed.r2.map(e => e.type),
    ['usage']
  );
  assert.deepEqual(
    store.where('runs', 'ticketId', 't2').map(r => r.events.length),
    [1]
  );
  assert.deepEqual(
    store.runEvents('r1', { limit: 2 }).map(e => e.text),
    [`event ${runEventWindow + 18}`, `event ${runEventWindow + 19}`]
  );
});

test('run columns stay in step with the record and serve where()', async t => {
  const store = createStore(await dataDir(t));
  t.after(() => store.close());
  store.put('runs', run('r1'));
  store.put('runs', run('r2', { status: 'failed', ticketId: 't2' }));
  store.put('runs', { ...store.get('runs', 'r1'), status: 'succeeded', endedAt: '2026-12-09T10:05:00.000Z' });
  assert.deepEqual(
    store.db
      .prepare('SELECT id, ticket_id, status, type, started_at, ended_at FROM runs ORDER BY rowid')
      .all()
      .map(r => ({ ...r })),
    [
      {
        id: 'r1',
        ticket_id: 't1',
        status: 'succeeded',
        type: 'execute',
        started_at: '2026-12-09T10:00:00.000Z',
        ended_at: '2026-12-09T10:05:00.000Z'
      },
      {
        id: 'r2',
        ticket_id: 't2',
        status: 'failed',
        type: 'execute',
        started_at: '2026-12-09T10:00:00.000Z',
        ended_at: null
      }
    ]
  );
  assert.deepEqual(
    store.where('runs', 'status', 'failed').map(r => r.id),
    ['r2']
  );
  assert.deepEqual(
    store.where('runs', 'ticketId', 't1').map(r => r.id),
    ['r1']
  );
  const plan = store.db
    .prepare('EXPLAIN QUERY PLAN SELECT data FROM runs WHERE status=?')
    .all('x')
    .map(r => r.detail)
    .join(' ');
  assert.match(plan, /runs_status/);
});

test('a new run row brings its events; deleting runs removes their events', async t => {
  const store = createStore(await dataDir(t));
  t.after(() => store.close());
  store.put('runs', run('r1', { events: [event(1), event(2)] }));
  assert.equal(store.runEventCount('r1'), 2);
  // An existing row ignores a supplied events list: events only grow by appending.
  store.put('runs', { ...store.get('runs', 'r1'), events: [event(9)] });
  assert.deepEqual(
    store.get('runs', 'r1').events.map(e => e.text),
    ['event 1', 'event 2']
  );
  store.db.exec('DELETE FROM runs');
  assert.equal(store.runEventCount('r1'), 0);
});

test('opening an older database moves embedded run events into run_events once', async t => {
  const dir = await dataDir(t);
  const old = new DatabaseSync(join(dir, 'peyton.sqlite'));
  old.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  old.exec(`CREATE INDEX runs_status ON runs(json_extract(data, '$.status'))`);
  const insert = old.prepare('INSERT INTO runs(id, data) VALUES (?, ?)');
  insert.run('r1', JSON.stringify(run('r1', { status: 'succeeded', events: [event(1), event(2, 'usage')] })));
  insert.run('r2', JSON.stringify(run('r2', { ticketId: 't2', status: 'failed', events: undefined })));
  old.close();

  let store = createStore(dir);
  assert.deepEqual(
    store.get('runs', 'r1').events.map(e => e.type),
    ['agent_message', 'usage']
  );
  assert.deepEqual(store.get('runs', 'r2').events, []);
  assert.doesNotMatch(String(store.db.prepare('SELECT data FROM runs WHERE id=?').get('r1').data), /"events"/);
  assert.deepEqual(
    store.where('runs', 'status', 'failed').map(r => r.id),
    ['r2']
  );
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
  store.close();

  // A second open does not copy events again.
  store = createStore(dir);
  t.after(() => store.close());
  assert.equal(store.runEventCount('r1'), 2);
});

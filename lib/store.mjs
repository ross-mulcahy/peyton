import { recoverRestore } from './restore-journal.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ticketBaseline } from './ticket-state.mjs';
import { upgradeCloudCapture } from './captures.mjs';
import { workerProviders } from './providers.mjs';

export const now = () => new Date().toISOString();
export const id = () => randomUUID();
export const statuses = ['inbox', 'ready', 'in_progress', 'review', 'done'];
export const fail = (message, status = 400) => Object.assign(new Error(message), { status });
export function text(value, label, max = 20000, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw fail(`${label} must be ${required ? 'non-empty text' : 'text'} of at most ${max} characters.`);
  }
  return value.trim();
}
export function choice(value, options, label) {
  if (!options.includes(value)) throw fail(`Invalid ${label}.`);
  return value;
}
/** @param {any[]} names */
export function phases(names = ['Execute', 'Verify']) {
  if (!Array.isArray(names) || !names.length || names.length > 8) throw fail('Use between 1 and 8 phases.');
  if (names.some(value => typeof value !== 'string' && (!value || typeof value !== 'object' || Array.isArray(value))))
    throw fail('Each phase needs a name.');
  return names.map(value => ({
    id: id(),
    name: text(typeof value === 'string' ? value : value.name, 'Phase', 100, true),
    status: 'pending',
    evidence: '',
    ...(typeof value === 'object' && value.assignment ? { assignment: value.assignment } : {})
  }));
}

// Run fields kept as real columns on the runs table, by record field.
const runColumns = Object.freeze({
  ticketId: 'ticket_id',
  status: 'status',
  type: 'type',
  startedAt: 'started_at',
  endedAt: 'ended_at'
});
const runColumnValue = value => (typeof value === 'string' ? value : null);
// How many of a run's latest events readers get as run.events, as when runs
// kept their own capped event list.
export const runEventWindow = 150;

// Schema version 1: run events move out of run rows into run_events, and run
// columns are filled from each record. Runs once per database, atomically.
function migrateRuns(db, runColumns, runColumnValue, insertEvent) {
  if (Number(db.prepare('PRAGMA user_version').get().user_version) >= 1) return;
  const fields = Object.keys(runColumns);
  db.exec('BEGIN IMMEDIATE');
  try {
    const update = db.prepare(
      `UPDATE runs SET data=?, ${fields.map(field => `${runColumns[field]}=?`).join(', ')} WHERE id=?`
    );
    for (const row of db.prepare('SELECT id, data FROM runs ORDER BY rowid').all()) {
      const { events, ...stored } = JSON.parse(String(row.data));
      for (const event of Array.isArray(events) ? events : []) insertEvent.run(row.id, JSON.stringify(event));
      update.run(JSON.stringify(stored), ...fields.map(field => runColumnValue(stored[field])), row.id);
    }
    db.exec('PRAGMA user_version = 1');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'peyton.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
  for (const table of [
    'projects',
    'tickets',
    'runs',
    'captures',
    'workspace_policies',
    'local_settings',
    'trash',
    'queue',
    'notifications'
  ])
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
  try {
    recoverRestore(db, directory);
  } catch (error) {
    db.close();
    throw error;
  }
  const tables = new Set([
    'projects',
    'tickets',
    'runs',
    'captures',
    'workspace_policies',
    'local_settings',
    'trash',
    'queue',
    'notifications'
  ]);
  // Records are JSON documents. Run fields read on every poll or background
  // tick are also real columns, kept in step by put(); other hot lookups use
  // expression indexes. Neither needs whole tables parsed.
  const runColumnNames = Object.keys(runColumns);
  const runColumnsPresent = new Set(
    db
      .prepare('PRAGMA table_info(runs)')
      .all()
      .map(column => String(column.name))
  );
  for (const field of runColumnNames)
    if (!runColumnsPresent.has(runColumns[field])) db.exec(`ALTER TABLE runs ADD COLUMN ${runColumns[field]} TEXT`);
  db.exec('DROP INDEX IF EXISTS runs_ticketId; DROP INDEX IF EXISTS runs_status;');
  db.exec(
    'CREATE INDEX IF NOT EXISTS runs_ticket_id ON runs(ticket_id); CREATE INDEX IF NOT EXISTS runs_status ON runs(status);'
  );
  db.exec(`CREATE INDEX IF NOT EXISTS notifications_key ON notifications(json_extract(data, '$.key'))`);
  // Run activity is append-only. A run row no longer grows (and is no longer
  // rewritten) with each event; readers get the latest runEventWindow events.
  db.exec(`CREATE TABLE IF NOT EXISTS run_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    data TEXT NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS run_events_run ON run_events(run_id, seq)');
  db.exec(`CREATE TRIGGER IF NOT EXISTS runs_delete_events AFTER DELETE ON runs
    BEGIN DELETE FROM run_events WHERE run_id = old.id; END`);
  const safe = table => {
    if (!tables.has(table)) throw new Error('Invalid table');
    return table;
  };
  const insertEvent = db.prepare('INSERT INTO run_events(run_id, data) VALUES (?, ?)');
  const eventsFor = db.prepare(
    'SELECT data FROM (SELECT seq, data FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq'
  );
  // Parse each bounded window once instead of allocating a SQLite result
  // object and calling JSON.parse for every event on a large board.
  const eventWindow = db.prepare(
    "SELECT group_concat(data, ',') AS items FROM (SELECT data FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?)"
  );
  /** Latest events of one run, oldest first. */
  const runEvents = (runId, { limit = runEventWindow } = {}) => {
    if (limit === runEventWindow) {
      const { items } = eventWindow.get(runId, limit);
      return items === null ? [] : JSON.parse('[' + items + ']').reverse();
    }
    return eventsFor.all(runId, limit).map(row => JSON.parse(String(row.data)));
  };
  const runEventCount = runId =>
    Number(db.prepare('SELECT COUNT(*) AS n FROM run_events WHERE run_id = ?').get(runId).n);
  // Progress still updates the browser, but only accounting events can affect
  // outcome statistics. Run, ticket, project and raw SQL writes still invalidate them.
  let progressEvents = 0;
  const appendRunEvent = (runId, event) => {
    insertEvent.run(runId, JSON.stringify(event));
    if (event.type !== 'usage') progressEvents++;
    return event;
  };
  // Runs are returned with their latest events attached as `events`, so readers
  // see the same shape as before events moved to their own table.
  // Use the (run_id, seq) index rather than ranking all events for a ticket.
  // A portable backup reads all events, including those outside the UI window.
  const rows = (table, result, includeDeleted, eventLimit = runEventWindow) => {
    const records = result.map(row => JSON.parse(String(row.data))).filter(row => includeDeleted || !row.deletedAt);
    if (table === 'runs')
      for (const run of records) run.events = eventLimit === 0 ? [] : runEvents(run.id, { limit: eventLimit });
    return records;
  };
  const all = (table, { includeDeleted = false, eventLimit = runEventWindow } = {}) =>
    rows(table, db.prepare(`SELECT data FROM ${safe(table)} ORDER BY rowid`).all(), includeDeleted, eventLimit);
  const get = (table, key, { includeDeleted = false } = {}) => {
    const row = db.prepare(`SELECT data FROM ${safe(table)} WHERE id=?`).get(key);
    if (!row) throw fail('Record not found.', 404);
    const value = JSON.parse(String(row.data));
    if (table === 'runs') value.events = runEvents(value.id);
    if (value.deletedAt && !includeDeleted) throw fail('This item is in Trash. Restore it before using it.', 404);
    return value;
  };
  // Records whose top-level `field` equals `value`. Uses an index where one exists.
  const where = (table, field, value, { includeDeleted = false } = {}) => {
    if (!/^[A-Za-z]+$/.test(field)) throw new Error('Invalid field');
    const column = table === 'runs' && runColumns[field] ? runColumns[field] : `json_extract(data, '$.${field}')`;
    return rows(
      table,
      db.prepare(`SELECT data FROM ${safe(table)} WHERE ${column}=? ORDER BY rowid`).all(value),
      includeDeleted
    );
  };
  // Increases whenever this connection changes any row, including bulk deletes.
  // Callers use it to reuse work while nothing has changed.
  const version = () => db.prepare('SELECT total_changes() AS n').get().n;
  const putRun = run => {
    const { events, ...stored } = run;
    const exists = db.prepare('SELECT 1 FROM runs WHERE id=?').get(run.id);
    const columns = runColumnNames.map(field => runColumns[field]);
    db.prepare(
      `INSERT INTO runs(id, data, ${columns.join(', ')}) VALUES (?, ?, ${columns.map(() => '?').join(', ')})
       ON CONFLICT(id) DO UPDATE SET data=excluded.data, ${columns.map(c => `${c}=excluded.${c}`).join(', ')}`
    ).run(run.id, JSON.stringify(stored), ...runColumnNames.map(field => runColumnValue(stored[field])));
    // Events arrive through appendRunEvent. A new run row (a restore, an import
    // or a test fixture) may bring its history with it.
    if (!exists && Array.isArray(events)) for (const event of events) appendRunEvent(run.id, event);
  };
  // Keep the last observed state before each transition, even on restart or
  // a write from a stale job object. Never copy credentials, grants or payloads.
  const put = (table, object) => {
    if (
      table === 'tickets' ||
      table === 'queue' ||
      (table === 'local_settings' && object.id.startsWith('project-objective:'))
    ) {
      const row = db.prepare(`SELECT data FROM ${safe(table)} WHERE id=?`).get(object.id);
      if (row) {
        const previous = JSON.parse(String(row.data));
        if (previous.projectId === object.projectId && previous.workspace === object.workspace) {
          const history = Array.isArray(previous.statusHistory) ? previous.statusHistory : [];
          if (previous.status && object.status && previous.status !== object.status) {
            const event = {
              at: previous.updatedAt ?? previous.createdAt,
              status: previous.status,
              runId: previous.activeRunId ?? previous.runId ?? null,
              reason: typeof previous.reason === 'string' ? previous.reason.slice(0, 1000) : ''
            };
            // Callers retain the supplied row for strict pre-import comparisons.
            // Keep it identical to the persisted snapshot, including this transition.
            object.statusHistory = [...history, event];
          } else if (history.length) object.statusHistory = history;
        }
      }
    }
    if (table === 'runs') putRun(object);
    else
      db.prepare(
        `INSERT INTO ${safe(table)}(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`
      ).run(object.id, JSON.stringify(object));
    return object;
  };
  migrateRuns(db, runColumns, runColumnValue, insertEvent);
  const atomic = fn => {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT peyton_atomic' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec(nested ? 'RELEASE SAVEPOINT peyton_atomic' : 'COMMIT');
      return result;
    } catch (error) {
      db.exec(nested ? 'ROLLBACK TO SAVEPOINT peyton_atomic; RELEASE SAVEPOINT peyton_atomic' : 'ROLLBACK');
      throw error;
    }
  };
  const newTicket = (project, input, ticketId = id()) =>
    put('tickets', {
      id: ticketId,
      projectId: project.id,
      workspace: project.workspace,
      title: text(input.title, 'Title', 200, true),
      requirements: text(input.requirements ?? '', 'Requirements'),
      acceptance: text(input.acceptance ?? '', 'Acceptance criteria'),
      ...(input.riskFirst ? { riskFirst: text(input.riskFirst, 'Riskiest assumption', 1000) } : {}),
      priority: choice(input.priority ?? 'medium', ['low', 'medium', 'high'], 'priority'),
      provider:
        input.provider === null || input.provider === ''
          ? null
          : choice(input.provider ?? 'codex', workerProviders, 'provider'),
      status: 'inbox',
      condition: '',
      revision: 1,
      budgetUsd: 0,
      dependencies: [],
      phases: phases(input.phases),
      questions: [],
      notes: [],
      reviews: [],
      captureId: input.captureId ?? null,
      createdAt: now(),
      updatedAt: now()
    });
  // Interrupted runs are never silently retried: they may have changed files.
  atomic(() => {
    for (const capture of all('captures', { includeDeleted: true })) {
      const upgraded = upgradeCloudCapture(capture);
      if (upgraded !== capture) put('captures', upgraded);
    }
    const firstExecution = new Map();
    for (const run of all('runs', { includeDeleted: true, eventLimit: 0 }))
      if (run.type === 'execute' && !firstExecution.has(run.ticketId)) firstExecution.set(run.ticketId, run);
    for (const ticket of all('tickets', { includeDeleted: true })) {
      const firstRun = firstExecution.get(ticket.id);
      let changed = false;
      if (!ticket.baseline && (firstRun || ticket.phases.some(phase => phase.status === 'completed'))) {
        ticket.baseline = ticketBaseline(
          firstRun?.context?.ticket ?? ticket,
          firstRun?.startedAt ?? ticket.updatedAt,
          firstRun?.id ?? null
        );
        changed = true;
      }
      if (ticket.guidance?.status === 'running') {
        ticket.guidance.status = 'interrupted';
        changed = true;
      }
      for (const review of ticket.decisionReviews ?? [])
        if (review.status === 'running') {
          review.status = 'interrupted';
          review.error = 'Peyton restarted during review. Retry explicitly.';
          changed = true;
        }
      if (changed) put('tickets', ticket);
    }
    for (const workspace of ['work', 'personal']) {
      if (!db.prepare('SELECT id FROM workspace_policies WHERE id=?').get(workspace))
        put('workspace_policies', { id: workspace, providers: ['codex', 'deepseek'] });
    }
    // Keep unrelated queued work running. A crash can happen after the run
    // starts but before its queue row is updated. Check both records and
    // protect any shared project folder left mid-edit.
    const running = where('runs', 'status', 'running');
    const interruptedByTicket = new Map(
      running
        .filter(
          r =>
            r.ticketId && r.type !== 'decision' && r.type !== 'chat' && r.type !== 'guidance' && !r.verificationRepair
        )
        .map(r => [r.ticketId, r])
    );
    const shared = new Set();
    for (const run of interruptedByTicket.values()) {
      if (!run.projectId || (!run.allowEdits && run.type !== 'verification')) continue;
      const ticket = get('tickets', run.ticketId);
      const project = get('projects', run.projectId);
      if (project.path && ticket.workCopy?.status !== 'active') shared.add(project.path);
    }
    const affectedProjects = new Set(
      all('projects')
        .filter(p => shared.has(p.path))
        .map(p => p.id)
    );
    for (const job of all('queue').filter(
      job => !['completed', 'cancelled', 'paused', 'awaiting_approval'].includes(job.status)
    )) {
      const interrupted = interruptedByTicket.get(job.ticketId);
      const unsafe = affectedProjects.has(job.projectId);
      put(
        'queue',
        interrupted || unsafe || job.status === 'running' || job.activeRunId
          ? {
              ...job,
              status: 'paused',
              ...(interrupted || unsafe
                ? { waitingOn: 'failure', activeRunId: interrupted?.id ?? job.activeRunId }
                : {}),
              reason: unsafe
                ? 'Peyton restarted during work in a shared folder. Check the files before resuming.'
                : 'Peyton restarted. Review the ticket and resume explicitly.',
              approval: null,
              updatedAt: now()
            }
          : { ...job, approval: null, updatedAt: now() }
      );
    }
    for (const run of running) {
      put('runs', {
        ...run,
        status: 'interrupted',
        error: 'Peyton stopped during this run. Inspect any file changes before starting another run.',
        endedAt: now()
      });
      // A disposable correction has no authority to alter the original ticket.
      if (interruptedByTicket.has(run.ticketId)) {
        const ticket = get('tickets', run.ticketId);
        // A recheck or a read-only review can run against an already
        // delivered ticket. The interrupted run cannot reopen the ticket.
        if (['review', 'done'].includes(ticket.status)) continue;
        put('tickets', { ...ticket, status: 'ready', condition: 'interrupted', updatedAt: now() });
      }
    }
  });
  return {
    db,
    all,
    where,
    version,
    outcomeVersion: () => Number(version()) - progressEvents,
    get,
    put,
    atomic,
    newTicket,
    appendRunEvent,
    runEvents,
    runEventCount,
    close: () => db.close()
  };
}

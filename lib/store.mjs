import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ticketBaseline } from './ticket-state.mjs';
import { upgradeCloudCapture } from './captures.mjs';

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
  // Records are JSON documents. These expression indexes serve the lookups that
  // run on every poll or background tick, so they do not parse whole tables.
  const indexed = { runs: ['ticketId', 'status'], notifications: ['key'] };
  for (const [table, fields] of Object.entries(indexed))
    for (const field of fields)
      db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${field} ON ${table}(json_extract(data, '$.${field}'))`);
  const safe = table => {
    if (!tables.has(table)) throw new Error('Invalid table');
    return table;
  };
  const all = (table, { includeDeleted = false } = {}) =>
    db
      .prepare(`SELECT data FROM ${safe(table)} ORDER BY rowid`)
      .all()

      .map(row => JSON.parse(String(row.data)))
      .filter(row => includeDeleted || !row.deletedAt);
  const get = (table, key, { includeDeleted = false } = {}) => {
    const row = db.prepare(`SELECT data FROM ${safe(table)} WHERE id=?`).get(key);
    if (!row) throw fail('Record not found.', 404);
    const value = JSON.parse(String(row.data));
    if (value.deletedAt && !includeDeleted) throw fail('This item is in Trash. Restore it before using it.', 404);
    return value;
  };
  // Records whose top-level `field` equals `value`. Uses an index where one exists.
  const where = (table, field, value, { includeDeleted = false } = {}) => {
    if (!/^[A-Za-z]+$/.test(field)) throw new Error('Invalid field');
    return db
      .prepare(`SELECT data FROM ${safe(table)} WHERE json_extract(data, '$.${field}')=? ORDER BY rowid`)
      .all(value)
      .map(row => JSON.parse(String(row.data)))
      .filter(row => includeDeleted || !row.deletedAt);
  };
  // Increases whenever this connection changes any row, including bulk deletes.
  // Callers use it to reuse work while nothing has changed.
  const version = () => db.prepare('SELECT total_changes() AS n').get().n;
  const put = (table, object) => {
    db.prepare(`INSERT INTO ${safe(table)}(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(
      object.id,
      JSON.stringify(object)
    );
    return object;
  };
  const atomic = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const newTicket = (project, input) =>
    put('tickets', {
      id: id(),
      projectId: project.id,
      workspace: project.workspace,
      title: text(input.title, 'Title', 200, true),
      requirements: text(input.requirements ?? '', 'Requirements'),
      acceptance: text(input.acceptance ?? '', 'Acceptance criteria'),
      priority: choice(input.priority ?? 'medium', ['low', 'medium', 'high'], 'priority'),
      provider:
        input.provider === null || input.provider === ''
          ? null
          : choice(input.provider ?? 'codex', ['codex', 'deepseek'], 'provider'),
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
    for (const run of all('runs', { includeDeleted: true }))
      if (run.type === 'execute' && !firstExecution.has(run.ticketId)) firstExecution.set(run.ticketId, run);
    for (const ticket of all('tickets', { includeDeleted: true })) {
      const firstRun = firstExecution.get(ticket.id);
      if (!ticket.baseline && (firstRun || ticket.phases.some(phase => phase.status === 'completed'))) {
        ticket.baseline = ticketBaseline(
          firstRun?.context?.ticket ?? ticket,
          firstRun?.startedAt ?? ticket.updatedAt,
          firstRun?.id ?? null
        );
      }
      for (const review of ticket.decisionReviews ?? [])
        if (review.status === 'running') {
          review.status = 'interrupted';
          review.error = 'Peyton restarted during review. Retry explicitly.';
        }
      put('tickets', ticket);
    }
    for (const workspace of ['work', 'personal']) {
      if (!db.prepare('SELECT id FROM workspace_policies WHERE id=?').get(workspace))
        put('workspace_policies', { id: workspace, providers: ['codex', 'deepseek'] });
    }
    for (const job of all('queue').filter(
      job => !['completed', 'cancelled', 'paused', 'awaiting_approval'].includes(job.status)
    ))
      put('queue', {
        ...job,
        status: 'paused',
        reason: 'Peyton restarted. Review the ticket and resume explicitly.',
        approval: null,
        updatedAt: now()
      });
    for (const run of where('runs', 'status', 'running')) {
      put('runs', {
        ...run,
        status: 'interrupted',
        error: 'Peyton stopped during this run. Inspect any file changes before starting another run.',
        endedAt: now()
      });
      if (run.ticketId && run.type !== 'decision') {
        const ticket = get('tickets', run.ticketId);
        put('tickets', { ...ticket, status: 'ready', condition: 'interrupted', updatedAt: now() });
      }
    }
  });
  return { db, all, where, version, get, put, atomic, newTicket, close: () => db.close() };
}

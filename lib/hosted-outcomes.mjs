import { createHash } from 'node:crypto';
import { journeySignal, featureKeys, journeyKeys, funnelKeys, dailyLimit } from './goal-journey.mjs';
import { productSignal } from './goal-renewal.mjs';

// Aggregate only the HTTP outcome of an authorized, valid save or archive.
// No cookies, identities, paths, request/response data or event logs. These
// are save attempts served during a release, not users or feature adoption.
const day = 86400000;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function receiptFor(tracking, release, rootId) {
  const receipt = JSON.parse(tracking);
  if (
    !hash(release) ||
    !uuid(rootId) ||
    receipt?.rootId !== rootId ||
    receipt.release !== release ||
    !uuid(receipt.id) ||
    !uuid(receipt.runId) ||
    !hash(receipt.delivery)
  )
    throw Error('Unbound delivery.');
  return receipt;
}

export function saveObserver(db, pointer) {
  let insert;
  return release => {
    try {
      const expected = pointer();
      if (!expected.tracking || expected.active !== release) return;
      receiptFor(expected.tracking, release, JSON.parse(expected.binding)?.rootId);
      return status => {
        if (![200, 409, 507].includes(status)) return;
        try {
          if (!insert) {
            db.exec(`CREATE TABLE IF NOT EXISTS save_outcomes (
              release TEXT NOT NULL, tracking TEXT NOT NULL, day INTEGER NOT NULL,
              succeeded INTEGER NOT NULL, conflicts INTEGER NOT NULL, full INTEGER NOT NULL,
              PRIMARY KEY(release,tracking,day)
            ) STRICT;
            CREATE TRIGGER IF NOT EXISTS expire_save_outcomes AFTER INSERT ON save_outcomes BEGIN
              DELETE FROM save_outcomes WHERE day NOT BETWEEN NEW.day-13 AND NEW.day
                OR (release=NEW.release AND tracking<>NEW.tracking)
                OR (release<>NEW.release AND release IS NOT (SELECT previous FROM site WHERE id=1));
            END;`);
            insert = db.prepare(`INSERT INTO save_outcomes
              SELECT active, tracking, ?, ?, ?, ? FROM site
              WHERE id=1 AND active=? AND tracking=? AND binding=?
              AND COALESCE((SELECT generation FROM recovery WHERE id=1),0)=?
              ON CONFLICT(release,tracking,day) DO UPDATE SET
                succeeded=succeeded+excluded.succeeded, conflicts=conflicts+excluded.conflicts, full=full+excluded.full`);
          }
          // Guard asynchronous writes against a promotion or rollback,
          // including a switch away and back to the same web bytes.
          insert.run(
            Math.floor(Date.now() / day),
            +(status === 200),
            +(status === 409),
            +(status === 507),
            release,
            expected.tracking,
            expected.binding,
            expected.generation
          );
        } catch {
          // A measurement failure must never change a save response.
        }
      };
    } catch {
      // Unavailable evidence is not an application failure.
    }
  };
}

function sample(rows, end) {
  const result = { attempts: 0, succeeded: 0, conflicts: 0, days: 0 };
  for (const row of rows) {
    if (row.day < end - 6) continue;
    if (![row.day, row.succeeded, row.conflicts, row.full].every(n => Number.isSafeInteger(n) && n >= 0))
      throw Error('Invalid save counters.');
    result.attempts += row.succeeded + row.conflicts + row.full;
    result.succeeded += row.succeeded;
    result.conflicts += row.conflicts;
    result.days++;
  }
  if (!Number.isSafeInteger(result.attempts) || result.days > 7) throw Error('Invalid save totals.');
  return result;
}

// Read under the same SQLite snapshot as the recovery receipt. Seven UTC
// dates for the active version, compared with up to seven ending on the last
// prior activity within fourteen dates. Ambiguous predecessors are excluded.
function readCounters(db, site, now, table, summarize, signalFor) {
  try {
    const root = JSON.parse(site.binding)?.rootId;
    receiptFor(site.tracking, site.active, root);
    const today = Math.floor(now / day);
    const rows = db
      .prepare(`SELECT * FROM ${table} WHERE release IN (?,?) AND day BETWEEN ? AND ? ORDER BY day DESC LIMIT 29`)
      .all(site.active, site.previous, today - 13, today);
    if (rows.length > 28) return;
    const current = summarize(
      rows.filter(r => r.release === site.active && r.tracking === site.tracking),
      today
    );
    const older = rows.filter(r => r.release === site.previous);
    let previous = null,
      previousHash;
    if (older.length && site.active !== site.previous && older.every(r => r.tracking === older[0].tracking)) {
      previousHash = receiptFor(older[0].tracking, site.previous, root).delivery;
      previous = summarize(older, older[0].day);
    }
    const signal = signalFor({ current, previous });
    if (signal) return { ...signal, ...(previousHash ? { previousHash } : {}) };
  } catch {
    // Older, damaged or unused counters must not suppress a health report.
  }
}

export function saveOutcome(db, site, now) {
  return readCounters(db, site, now, 'save_outcomes', sample, values =>
    productSignal({ status: 'healthy', outcome: { metric: 'saveSuccess', ...values } })
  );
}

// The receipt digest binds the page to a delivery, even for successive
// projects with identical web bytes. No project ID or session ID is sent.
export function journeyScope(site, release) {
  try {
    if (site.active !== release || !site.tracking) return;
    receiptFor(site.tracking, release, JSON.parse(site.binding)?.rootId);
    return createHash('sha256').update(site.tracking).digest('hex');
  } catch {
    // Unmanaged and reverted releases have no eligible receipt.
  }
}

const legacyFields = [...journeyKeys, ...featureKeys];
const fields = [...legacyFields, ...funnelKeys];
const lookupStages = ['found', 'empty', 'recovered'];
const outcomes = ['succeeded', 'cancelled', 'left'];
function lookup(stage) {
  return {
    lookups: +(stage !== 'direct'),
    empty: +(stage === 'empty' || stage === 'recovered'),
    recovered: +(stage === 'recovered')
  };
}
function increments(event) {
  if (typeof event !== 'string') return;
  const [kind, key, ...extra] = event.split(':');
  if (kind === 'editor' && extra.length === 2) {
    const [issue, result] = extra;
    if (
      !(key === 'direct' || lookupStages.includes(key)) ||
      !['clear', 'feedback', 'invalid', 'retry', 'both'].includes(issue) ||
      !outcomes.includes(result)
    )
      return;
    const succeeded = result === 'succeeded';
    const validation = issue === 'invalid' || issue === 'both';
    const retries = issue === 'retry' || issue === 'both';
    return {
      attempts: 1,
      succeeded: +succeeded,
      cancelled: +(result === 'cancelled'),
      friction: +(issue !== 'clear'),
      ...lookup(key),
      edits: +(key !== 'direct'),
      completed: +(key !== 'direct' && succeeded),
      validation: +validation,
      corrected: +(validation && succeeded),
      retries: +retries,
      retrySuccess: +(retries && succeeded)
    };
  }
  if (extra.length) return;
  if (kind === 'lookup' && lookupStages.includes(key)) return lookup(key);
  if (['first', 'more'].includes(kind) && featureKeys.includes(key)) return { views: +(kind === 'first'), [key]: 1 };
  if (['exit', 'retry'].includes(kind) && outcomes.includes(key))
    return {
      attempts: 1,
      succeeded: +(key === 'succeeded'),
      cancelled: +(key === 'cancelled'),
      friction: +(kind === 'retry')
    };
}

// Only compile SQL from the fixed field list. Never record the received
// event string, URL, identity, per-document state or interaction sequence.
export function journeyObserver(db, pointer) {
  let insert;
  return (release, bytes) => {
    try {
      const expected = pointer();
      const input = JSON.parse(bytes);
      if (
        !Array.isArray(input) ||
        input.length !== 2 ||
        !hash(input[0]) ||
        input[0] !== journeyScope(expected, release)
      )
        return false;
      const delta = increments(input[1]);
      if (!delta) return false;
      if (!insert) {
        db.exec(`CREATE TABLE IF NOT EXISTS journey_outcomes (
          release TEXT NOT NULL, tracking TEXT NOT NULL, day INTEGER NOT NULL,
          ${fields.map(key => 'n_' + key + ' INTEGER NOT NULL').join(',')},
          PRIMARY KEY(release,tracking,day)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS expire_journey_outcomes AFTER INSERT ON journey_outcomes BEGIN
          DELETE FROM journey_outcomes WHERE day NOT BETWEEN NEW.day-13 AND NEW.day
            OR (release=NEW.release AND tracking<>NEW.tracking)
            OR (release<>NEW.release AND release IS NOT (SELECT previous FROM site WHERE id=1));
        END;`);
        // Upgrade existing buckets without inventing evidence for older
        // editors. Previously loaded pages can still submit legacy events.
        const columns = new Set(
          db
            .prepare('PRAGMA table_info(journey_outcomes)')
            .all()
            .map(row => row.name)
        );
        for (const key of funnelKeys)
          if (!columns.has('n_' + key))
            db.exec('ALTER TABLE journey_outcomes ADD COLUMN n_' + key + ' INTEGER NOT NULL DEFAULT 0');
        insert =
          db.prepare(`INSERT INTO journey_outcomes (release,tracking,day,${fields.map(key => 'n_' + key).join(',')})
          SELECT active, tracking, ?, ${fields.map(() => '?').join(',')} FROM site
          WHERE id=1 AND active=? AND tracking=? AND binding=?
          ON CONFLICT(release,tracking,day) DO UPDATE SET
            ${fields.map(key => 'n_' + key + '=n_' + key + '+excluded.n_' + key).join(',')}
          WHERE n_attempts+n_lookups-n_edits+${featureKeys.map(key => 'n_' + key).join('+')} < ${dailyLimit}`);
      }
      return (
        insert.run(
          Math.floor(Date.now() / day),
          ...fields.map(key => delta[key] ?? 0),
          release,
          expected.tracking,
          expected.binding
        ).changes === 1
      );
    } catch {
      return false;
    }
  };
}

function journeys(rows, end) {
  const values = Object.fromEntries(fields.map(key => [key, 0]));
  let days = 0;
  for (const row of rows) {
    if (row.day < end - 6) continue;
    if (!Number.isSafeInteger(row.day)) throw Error('Invalid journey date.');
    for (const key of fields) {
      if (funnelKeys.includes(key) && !Object.hasOwn(row, 'n_' + key)) continue;
      const count = row['n_' + key];
      if (!Number.isSafeInteger(count) || count < 0 || count > dailyLimit) throw Error('Invalid journey counter.');
      values[key] += count;
    }
    days++;
  }
  const funnel = Object.fromEntries(funnelKeys.map(key => [key, values[key]]));
  return {
    ...values,
    days,
    ...(Object.values(funnel).some(n => n > 0) ? { funnel } : {}),
    features: Object.fromEntries(featureKeys.map(key => [key, values[key]]))
  };
}

export function journeyOutcome(db, site, now) {
  return readCounters(db, site, now, 'journey_outcomes', journeys, values =>
    journeySignal({ status: 'healthy', journey: { metric: 'workflowCompletion', ...values } })
  );
}

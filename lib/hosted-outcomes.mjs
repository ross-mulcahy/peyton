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
export function saveOutcome(db, site, now) {
  try {
    const root = JSON.parse(site.binding)?.rootId;
    receiptFor(site.tracking, site.active, root);
    const today = Math.floor(now / day);
    const rows = db
      .prepare(`SELECT * FROM save_outcomes WHERE release IN (?,?) AND day BETWEEN ? AND ? ORDER BY day DESC LIMIT 29`)
      .all(site.active, site.previous, today - 13, today);
    if (rows.length > 28) return;
    const current = sample(
      rows.filter(r => r.release === site.active && r.tracking === site.tracking),
      today
    );
    const older = rows.filter(r => r.release === site.previous);
    let previous = null,
      previousHash;
    if (older.length && site.active !== site.previous && older.every(r => r.tracking === older[0].tracking)) {
      previousHash = receiptFor(older[0].tracking, site.previous, root).delivery;
      previous = sample(older, older[0].day);
    }
    const signal = productSignal({ status: 'healthy', outcome: { metric: 'saveSuccess', current, previous } });
    if (signal) return { ...signal, ...(previousHash ? { previousHash } : {}) };
  } catch {
    // Older, damaged or unused counters must not suppress a health report.
  }
}

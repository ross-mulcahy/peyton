import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSite } from '../lib/hosted-app.mjs';
import { fixture, reader } from './private-upgrade-fixture.mjs';

const value = label => ({ label: 'Synthetic note ' + label });
const previous = (site, revision) => site.admin('state?revision=' + revision);

test('old private recovery points gain a lookup index and stay out of portable backups', async t => {
  const { site, write, publish } = await fixture(t);
  await write('records/notes/kept', 0, value(1));
  await publish(reader + '// updated', async () => true);
  await write('records/notes/later', 0, value(2));
  site.restorePrivate(site.recoveryPoint().id);
  const db = new DatabaseSync(join(site.dir, 'site.sqlite'));
  try {
    db.exec('DROP INDEX restore_identity');
    const reopened = openSite(site.dir);
    try {
      assert.deepEqual(reopened.recoveryPoint(), site.recoveryPoint());
      assert.ok(
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='index' AND name='restore_identity' AND tbl_name='restore_records'"
          )
          .get()
      );
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
  }
  const folder = join(site.dir, '..', 'portable');
  await site.backup(folder);
  const copy = new DatabaseSync(join(folder, 'site.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(
      copy.prepare("SELECT name FROM sqlite_schema WHERE name='private_restore' OR name GLOB 'restore_*'").all(),
      []
    );
    assert.equal(copy.prepare('SELECT COUNT(*) AS count FROM wp_peyton_records').get().count, 1);
  } finally {
    copy.close();
  }
});

test('restore and undo reject stale record edits across collections, archived items and reused slots', async t => {
  const { site, write, publish } = await fixture(t);
  const note = 'records/notes/one',
    draft = 'records/drafts/one',
    added = 'records/notes/later';
  const archive = (path, revision, status = 200) => write(path, revision, null, { method: 'DELETE', status });
  const stale = (path, revision) => write(path, revision, value('stale'), { status: 409 });
  const check = async (path, revision, saved, archived = false) => {
    assert.deepEqual(await site.admin(path), { id: path.split('/').at(-1), revision, data: value(saved), archived });
  };
  await write(note, 0, value(1));
  await write(draft, 0, value(2));
  await archive(draft, 1);
  await publish(reader + '// updated', async () => true);
  await archive(note, 1);
  await write(draft, 2, value(3));
  await write(added, 0, value(4));
  site.restorePrivate(site.recoveryPoint().id);
  await check(note, 3, 1);
  await check(draft, 4, 2, true);
  await stale(note, 2);
  await archive(note, 2, 409);
  await stale(draft, 3);
  await stale(added, 1);

  // The added note's original slot is now occupied by a different collection.
  // Re-create the same id in a later slot and edit it before undoing.
  await write('records/drafts/later', 0, value(5));
  await check('records/drafts/later', 1, 5);
  await write(added, 0, value(6));
  await stale(added, 1);
  await check(added, 2, 6);
  await write(added, 2, value(7));
  await write(note, 3, value(8));
  site.restorePrivate(site.recoveryPoint().id);
  await stale(added, 3);
  await archive(added, 3, 409);
  await stale(note, 4);
  await stale(draft, 4);
  await check(added, 4, 4);
  await check(note, 5, 1, true);
  await check(draft, 5, 3);
  await write(added, 4, value(9));
  await check(added, 5, 9);
});

test('creating empty state again after restore cannot revive a previous page’s revision', async t => {
  const { site, write, publish } = await fixture(t);
  await write('records/notes/only', 0, value('retained'));
  await publish(reader + '// updated', async () => true);
  await write('state', 0, value(1));
  await write('state', 1, value(2));
  site.restorePrivate(site.recoveryPoint().id);
  assert.deepEqual(await site.admin('state'), { revision: 0, data: null });
  await write('state', 0, value(3));
  for (const revision of [1, 2]) {
    await write('state', revision, value('stale'), { status: 409 });
    await assert.rejects(previous(site, revision), /Revision unavailable/);
  }
  assert.deepEqual(await site.admin('state'), { revision: 3, data: value(3) });
  site.restorePrivate(site.recoveryPoint().id);
  assert.deepEqual(await site.admin('state'), { revision: 4, data: value(2) });
  assert.deepEqual(await previous(site, 3), { revision: 3, data: value(3) });
  await write('state', 3, value('stale'), { status: 409 });
});

test('a staged repair still blocks an app switch before automatic rollback', async t => {
  const { site, write, publish } = await fixture(t);
  await write('state', 0, value(1));
  const active = await publish(reader + '// updated', async () => true);
  await write('state', 1, value(2));
  const point = site.recoveryPoint();
  assert.equal(point.dataOnly, false);
  const health = site.protection();
  site.recordHealth(site.pointer(), health, { ...health, active, status: 'blocked', incident: active });
  assert.deepEqual(await publish(reader + '// staged'), { staged: true });
  const pointer = site.pointer();
  assert.equal(site.recoveryPoint(), null);
  assert.throws(() => site.restorePrivate(point.id), { status: 409 });
  assert.deepEqual(site.pointer(), pointer);
  assert.equal(site.protection().candidate.state, 'pending');
  assert.deepEqual(await site.admin('state'), { revision: 2, data: value(2) });
});

test('restoring and undoing preserve the exact last three state revisions, including intervening saves', async t => {
  const { site, write, publish } = await fixture(t);
  for (let revision = 1; revision <= 3; revision++) await write('state', revision - 1, value(revision));
  await publish(reader + '// updated', async () => true);
  await write('state', 3, value(4));
  await write('state', 4, value(5));

  async function check(revision, current, ...earlier) {
    assert.deepEqual(await site.admin('state'), { revision, data: value(current) });
    for (const [offset, saved] of earlier.entries()) {
      const prior = revision - offset - 1;
      assert.deepEqual(await previous(site, prior), { revision: prior, data: value(saved) });
    }
    await assert.rejects(previous(site, revision - 4), /Revision unavailable/);
  }
  await check(5, 5, 4, 3, 2);
  const event = site.restorePrivate(site.recoveryPoint().id);
  assert.doesNotMatch(JSON.stringify(event), /Synthetic note/);
  await check(6, 3, 5, 4, 3);
  await write('state', 6, value(7));
  await check(7, 7, 3, 5, 4);
  site.restorePrivate(site.recoveryPoint().id);
  await check(8, 5, 7, 3, 5);
  await write('state', 8, value(9));
  await check(9, 9, 5, 7, 3);
});

test('undoing a restore to an empty state does not invent a predecessor from another revision', async t => {
  const { site, write, publish } = await fixture(t);
  await publish(reader + '// updated', async () => true);
  await write('state', 0, value(1));
  await write('state', 1, value(2));
  site.restorePrivate(site.recoveryPoint().id);
  assert.deepEqual(await site.admin('state'), { revision: 0, data: null });
  site.restorePrivate(site.recoveryPoint().id);
  assert.deepEqual(await site.admin('state'), { revision: 3, data: value(2) });
  await assert.rejects(previous(site, 2), /Revision unavailable/);
  await write('state', 3, value(4));
  assert.deepEqual(await previous(site, 3), { revision: 3, data: value(2) });
});

test('discarding the repair copy cannot revive stale record versions or expose the extra point in an export', async t => {
  const { site, write, publish, active } = await fixture(t);
  const original = 'records/notes/first';
  const later = 'records/notes/next';
  await write(original, 0, value(1));
  const failed = await publish(reader + '// faulty', async () => true);
  await write(original, 1, value(2));
  await write(later, 0, value(3));
  const health = fields => assert.equal(site.recordHealth(site.pointer(), site.protection(), fields), true);
  health({ status: 'suspect', fallback: active, failures: 1 });
  health({ status: 'rolled_back', failed, incident: failed, active, proved: active });
  const repair = () => publish(reader + '// repaired', async () => true);
  assert.deepEqual(await repair(), { staged: true });
  const candidate = site.protection().candidate;
  health({
    ...site.protection(),
    status: 'healthy',
    candidate: { ...candidate, state: 'passed', checkedAt: new Date().toISOString() }
  });
  assert.equal(await repair(), candidate.release);
  const point = site.recoveryPoint();
  assert.ok(point.retained);
  site.restorePrivate(point.id);
  assert.deepEqual((await site.admin(original)).data, value(1));
  assert.equal((await site.admin('records/notes')).items.length, 1);
  await write(original, 2, value(7), { status: 409 });
  const folder = join(site.dir, '..', 'export-after-repair');
  await site.backup(folder);
  const copy = new DatabaseSync(join(folder, 'site.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(
      copy.prepare("SELECT name FROM sqlite_schema WHERE name='private_restore' OR name GLOB 'restore_*'").all(),
      []
    );
    assert.equal(copy.prepare('SELECT COUNT(*) AS count FROM wp_peyton_records').get().count, 1);
  } finally {
    copy.close();
  }
  const undo = site.recoveryPoint();
  assert.ok(undo.undo && undo.retained);
  assert.throws(() => site.dismissRecoveryPoint(point.id), { status: 409 });
  site.dismissRecoveryPoint(undo.id);
  assert.throws(() => site.restorePrivate(undo.id), { status: 409 });
  // A later deployment replaces the ordinary snapshot containing this id.
  health({ status: 'healthy', active: candidate.release, proved: candidate.release, confirmations: 2 });
  await publish(reader + '// following update', async () => true);
  await write(later, 0, value(4));
  assert.equal((await site.admin(later)).revision, 2);
  await write(later, 1, value(7), { status: 409 });
  assert.deepEqual((await site.admin(later)).data, value(4));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { reapply } from '../src/editor.js';

const row = (revision, data) => Object.freeze({ revision, data: Object.freeze(data) });
const base = row(7, { lead: 'Build', bench: 'A', units: 12, ready: true });
const latest = row(9, { ...base.data, bench: 'C', notes: 'Inspect' });

test('an unchanged field from the full editor cannot undo a concurrent update', () => {
  const draft = Object.freeze({ ...base.data, lead: 'Design' });
  assert.deepEqual(reapply(base, draft, latest), row(9, { ...latest.data, lead: 'Design' }));
});

test('sparse clears preserve unknown fields, omissions and newer edits', () => {
  const draft = Object.freeze({ lead: '', units: 0, ready: false });
  assert.deepEqual(reapply(base, draft, latest), row(9, { ...latest.data, ...draft }));
  assert.deepEqual(reapply(base, base.data, latest), latest);
});

test('one contested edit blocks the entire reapplication, identical edits agree', () => {
  assert.equal(reapply(base, { lead: '', bench: 'B' }, latest), null);
  const same = reapply(base, { bench: 'C', lead: '' }, latest);
  assert.deepEqual(same, row(9, { ...latest.data, lead: '' }));
});

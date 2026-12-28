import test from 'node:test';
import assert from 'node:assert/strict';
import { reapply } from '../src/editor.js';

test('a new assignment is submitted against the latest revision', () => {
  const base = { revision: 1, data: { bench: 'A', lead: '' } };
  const draft = { bench: 'A', lead: 'Assembly' };
  const latest = { revision: 2, data: { ...base.data } };
  assert.deepEqual(reapply(base, draft, latest), { revision: 2, data: draft });
});

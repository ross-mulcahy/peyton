import test from 'node:test';
import assert from 'node:assert/strict';
import { joinTests } from '../src/join.js';

const ids = ['z', 'a'];
const row = (id, tests, parent = null) => ({ id, parent, tests, passed: true });
const left = row('z', 8, 'root'), right = row('a', 10, 'root'), base = row('root', 7, 'older');

test('only the shared parent and two siblings contribute, in stable plan order', () => {
  const receipts = [right, row('older', 4), base, left, row('other', 100)];
  const before = structuredClone(receipts);
  assert.deepEqual(joinTests(ids, receipts, 2), { dependencies: ['z', 'a'], minimumTests: 11 });
  assert.deepEqual(receipts, before);
  assert.deepEqual(ids, ['z', 'a']);
});

test('initial tickets share any inherited coverage, including zero', () => {
  const receipts = [row('a', 6), row('z', 5)];
  assert.deepEqual(joinTests(ids, receipts, 4), { dependencies: ids, minimumTests: 7 });
  assert.deepEqual(joinTests(ids, receipts), { dependencies: ids, minimumTests: 11 });
  assert.equal(joinTests(ids, receipts, 5), null);
});

test('missing, duplicate, inconsistent or failed evidence closes the join', () => {
  for (const receipts of [
    null, [left, right], [left, right, base, base], [left, right, left, base],
    [left, right, { ...base, passed: false }], [left, { ...right, passed: 'true' }, base],
    [left, row('a', 9, 'older'), base, row('older', 4)], [row('a', 9, 'z'), row('z', 8, 'z')],
    [left, right, row('root', 8)], [left, right, row('root', 0)],
    [left, { ...right, parent: undefined }, base], [{ id: 'a', passed: true, tests: 5 }, { id: 'z', passed: true, tests: 6 }]
  ]) assert.equal(joinTests(ids, receipts), null);
});

test('reject invalid identifiers and test counts without coercing values', () => {
  for (const bad of [null, [], ['a'], ['z', 'z'], ['z', 'a', 'root'], ['z', ' ']])
    assert.equal(joinTests(bad, [left, right, base, row(' ', 10, 'root')]), null);
  for (const bad of [-1, '8', NaN, 8.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(joinTests(ids, [{ ...left, tests: bad }, right, base]), null);
    assert.equal(joinTests(ids, [row('a', 10), row('z', 12)], bad), null);
  }
  assert.equal(joinTests(ids, [row('a', Number.MAX_SAFE_INTEGER), row('z', 1)]), null);
});

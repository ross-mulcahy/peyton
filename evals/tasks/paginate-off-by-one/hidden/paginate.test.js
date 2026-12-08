import test from 'node:test';
import assert from 'node:assert/strict';
import { paginate } from '../src/paginate.js';
const items = [1, 2, 3, 4, 5];
test('page 1 starts at the first item', () => assert.deepEqual(paginate(items, 1, 2).items, [1, 2]));
test('last partial page is returned', () => assert.deepEqual(paginate(items, 3, 2).items, [5]));
test('totalPages counts a partial last page', () => assert.equal(paginate(items, 1, 2).totalPages, 3));
test('exact multiple has no extra page', () => assert.equal(paginate([1, 2, 3, 4], 1, 2).totalPages, 2));
test('empty list has zero pages', () => assert.equal(paginate([], 1, 2).totalPages, 0));

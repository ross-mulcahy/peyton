import test from 'node:test';
import assert from 'node:assert/strict';
import { paginate } from '../src/paginate.js';
test('paginate returns the requested page number', () => assert.equal(paginate([1, 2, 3], 1, 2).page, 1));

import test from 'node:test';
import assert from 'node:assert/strict';
import { stats } from '../src/stats.js';
test('stats', () => assert.deepEqual(stats([1, 2, 3]), { count: 3, sum: 6, mean: 2 }));

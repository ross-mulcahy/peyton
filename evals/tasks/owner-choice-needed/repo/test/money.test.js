import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPrice } from '../src/money.js';
test('two decimals', () => assert.equal(formatPrice(1234), '12.34'));

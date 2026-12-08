import test from 'node:test';
import assert from 'node:assert/strict';
import { isLeapYear } from '../src/leap.js';
test('divisible by 4', () => { assert.equal(isLeapYear(2024), true); assert.equal(isLeapYear(2023), false); });
test('century rule', () => { assert.equal(isLeapYear(1900), false); assert.equal(isLeapYear(2000), true); });
test('rejects non-integers', () => { assert.throws(() => isLeapYear(2024.5), TypeError); assert.throws(() => isLeapYear('2024'), TypeError); });

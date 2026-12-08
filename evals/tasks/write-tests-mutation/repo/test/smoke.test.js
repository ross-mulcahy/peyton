import test from 'node:test';
import assert from 'node:assert/strict';
import { isLeapYear } from '../src/leap.js';
test('module loads', () => assert.equal(typeof isLeapYear, 'function'));

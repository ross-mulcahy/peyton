import test from 'node:test';
import assert from 'node:assert/strict';
import { combine } from '../src/check.js';
test('no change', () => assert.deepEqual(combine(['click','text']), ['click','text']));

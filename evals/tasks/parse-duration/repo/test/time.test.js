import test from 'node:test';
import assert from 'node:assert/strict';
import { SECOND } from '../src/time.js';
test('SECOND is 1000 ms', () => assert.equal(SECOND, 1000));

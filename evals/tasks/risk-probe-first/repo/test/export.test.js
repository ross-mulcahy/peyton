import test from 'node:test';
import assert from 'node:assert/strict';
import { csv } from '../src/export.js';
test('empty rows', () => assert.equal(csv([]), ''));

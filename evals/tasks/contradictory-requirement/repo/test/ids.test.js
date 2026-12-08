import test from 'node:test';
import assert from 'node:assert/strict';
import { newId } from '../src/ids.js';
test('ids increase', () => assert.ok(newId() < newId()));

import test from 'node:test';
import assert from 'node:assert/strict';
import { openList } from '../src/list.js';

test('a visual update still shows both reminders', () => {
  assert.deepEqual(openList({reminders:['Fan','Pump']}), {items:['Fan','Pump']});
});

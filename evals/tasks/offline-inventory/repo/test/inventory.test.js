import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory } from '../src/inventory.js';
test('unseen warehouses return an empty list',()=>assert.deepEqual(inventory().get('west',1),[]));

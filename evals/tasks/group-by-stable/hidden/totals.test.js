import test from 'node:test';
import assert from 'node:assert/strict';
import { totalsByCustomer } from '../src/report.js';
const orders = [{ id: 1, customer: 'Ben', amount: 5 }, { id: 2, customer: 'Ana', amount: 7 }, { id: 3, customer: 'Cy', amount: 12 }, { id: 4, customer: 'Ben', amount: 7 }, { id: 5, customer: 'Dee', amount: 12 }];
test('sums per customer, highest first, ties keep first appearance', () => assert.deepEqual(totalsByCustomer(orders), [{ customer: 'Ben', total: 12 }, { customer: 'Cy', total: 12 }, { customer: 'Dee', total: 12 }, { customer: 'Ana', total: 7 }]));
test('empty input', () => assert.deepEqual(totalsByCustomer([]), []));
test('does not mutate input', () => { const copy = structuredClone(orders); totalsByCustomer(orders); assert.deepEqual(orders, copy); });

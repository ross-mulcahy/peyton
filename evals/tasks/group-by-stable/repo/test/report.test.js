import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from '../src/report.js';
test('summarize lists orders', () => assert.deepEqual(summarize([{ id: 1, customer: 'Ana', amount: 5 }]), ['Ana: 5']));

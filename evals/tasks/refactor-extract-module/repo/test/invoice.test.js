import test from 'node:test';
import assert from 'node:assert/strict';
import { invoice } from '../src/invoice.js';
test('GB invoice', () => assert.deepEqual(invoice({ name: 'A', country: 'GB' }, [{ unitCents: 1000, qty: 2 }]), { customer: 'A', subtotal: 2000, tax: 400, total: 2400 }));

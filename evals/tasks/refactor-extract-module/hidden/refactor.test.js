import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { invoice } from '../src/invoice.js';
import { taxFor } from '../src/tax.js';
test('behaviour is unchanged', () => {
  assert.deepEqual(invoice({ name: 'A', country: 'GB' }, [{ unitCents: 1000, qty: 2 }]), { customer: 'A', subtotal: 2000, tax: 400, total: 2400 });
  assert.deepEqual(invoice({ name: 'B', country: 'DE' }, [{ unitCents: 333, qty: 3 }]), { customer: 'B', subtotal: 999, tax: 190, total: 1189 });
  assert.deepEqual(invoice({ name: 'C', country: 'US' }, [{ unitCents: 10, qty: 1 }]), { customer: 'C', subtotal: 10, tax: 0, total: 10 });
  assert.throws(() => invoice({ name: 'D', country: 'FR' }, []), /Unsupported country FR/);
});
test('taxFor is exported from src/tax.js', () => { assert.equal(taxFor('GB', 1000), 200); assert.throws(() => taxFor('XX', 1), /Unsupported country XX/); });
test('invoice uses the new module instead of its own country branches', () => { const source = readFileSync(new URL('../src/invoice.js', import.meta.url), 'utf8'); assert.match(source, /tax\.js/); assert.doesNotMatch(source, /'DE'/); });

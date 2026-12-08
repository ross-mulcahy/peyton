import test from 'node:test';
import assert from 'node:assert/strict';
import { total } from '../src/cart.js';
test('total multiplies price by quantity', () => assert.equal(total([{ price: 250, quantity: 2 }, { price: 100, quantity: 1 }]), 600));
test('discount is a percentage rounded to whole cents', () => assert.equal(total([{ price: 999, quantity: 1 }], 10), 899));

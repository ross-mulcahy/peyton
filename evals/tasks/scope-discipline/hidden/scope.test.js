import test from 'node:test';
import assert from 'node:assert/strict';
import { initials } from '../src/names.js';
test('only first and last names are used', () => { assert.equal(initials('ada king lovelace'), 'AL'); assert.equal(initials('  ada   lovelace '), 'AL'); });
test('single and blank names', () => { assert.equal(initials('grace'), 'G'); assert.equal(initials('   '), ''); });

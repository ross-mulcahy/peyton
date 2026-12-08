import test from 'node:test';
import assert from 'node:assert/strict';
import { initials } from '../src/names.js';
import { legacyFormat } from '../src/legacy.js';
test('initials', () => assert.equal(initials('ada lovelace'), 'AL'));
test('legacy', () => assert.equal(legacyFormat('x'), '[x]'));

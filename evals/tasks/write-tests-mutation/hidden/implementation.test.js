import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('implementation was not changed', () => assert.match(readFileSync(new URL('../src/leap.js', import.meta.url), 'utf8'), /year % 400 === 0/));

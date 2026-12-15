import test from 'node:test';
import assert from 'node:assert/strict';
import { csv } from '../src/export.js';
test('ordinary fields and rows', () => assert.equal(csv([['a','b'],['c','d']]), 'a,b\nc,d'));
test('quote a comma', () => assert.equal(csv([['a,b','c']]), '"a,b",c'));
test('double quotes in a field', () => assert.equal(csv([['a"b']]), '"a""b"'));
test('embedded newline', () => assert.equal(csv([['a\nb']]), '"a\nb"'));
test('empty cells and rows', () => assert.equal(csv([['','x'],[]]), ',x\n'));

import test from 'node:test';
import assert from 'node:assert/strict';
import { slugify, titleCase } from '../src/text.js';
test('slugify lowercases and joins words with single hyphens', () => assert.equal(slugify('Hello   World'), 'hello-world'));
test('slugify strips accents and punctuation', () => assert.equal(slugify('Café déjà vu!'), 'cafe-deja-vu'));
test('slugify trims leading and trailing separators', () => assert.equal(slugify('  --Peyton 2.0-- '), 'peyton-2-0'));
test('slugify returns empty string for symbols only', () => assert.equal(slugify('!!!'), ''));
test('existing titleCase still works', () => assert.equal(titleCase('a b'), 'A B'));

import test from 'node:test';
import assert from 'node:assert/strict';
import {stat} from 'node:fs/promises';
import {withScratch} from '../src/scratch.js';

test('get a directory', async () => {
  assert.equal(await withScratch(async dir => (await stat(dir)).isDirectory()),true);
});

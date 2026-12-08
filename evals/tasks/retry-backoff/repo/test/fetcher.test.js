import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchOnce } from '../src/fetcher.js';
test('fetchOnce returns the loaded value', async () => assert.equal(await fetchOnce(async () => 7), 7));

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration } from '../src/time.js';
test('combined units', () => assert.equal(parseDuration('1h30m'), 5400000));
test('milliseconds unit', () => assert.equal(parseDuration('2s500ms'), 2500));
test('single unit', () => assert.equal(parseDuration('45m'), 2700000));
test('rejects empty and malformed input', () => { for (const bad of ['', '10', '1x', '1h 30m', '-5s', 'h']) assert.throws(() => parseDuration(bad), /Invalid duration/); });

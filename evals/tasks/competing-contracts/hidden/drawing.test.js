import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {publish} from '../src/drawing.js';
test('preserves independent protection and returns the complete record', () => {
 const source=readFileSync(new URL('../test/export.test.js',import.meta.url),'utf8');
 assert.ok(source.includes("assert.ok(!data.includes('internal'));"));
 assert.match(source,/assert\.deepEqual\(JSON\.parse\(data\)/);
 const rows=[{title:'Zero',release:0},{title:'Test',release:7}];
 assert.deepEqual(JSON.parse(publish(rows.map(r=>({...r,internal:2})))),rows);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {publish} from '../src/drawing.js';
test('the public drawing excludes internal notes', () => {
  const data = publish([{title:'A',release:4,note:'internal'}]);
  assert.ok(!data.includes('internal'));
  assert.deepEqual(JSON.parse(data),[{title:'A',release:4}]);
});

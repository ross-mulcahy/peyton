import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutSummary } from '../src/summary.js';

const desktop = { name: 'desktop', passed: true, layout: [{ headers: 4, splitWords: 0, overflow: 0 }] };
const mobile = { name: 'mobile', passed: true, layout: [{ headers: 3, splitWords: 1, overflow: 0 }] };

test('the mobile header split is visible even though both browser checks passed', () => {
  assert.equal(layoutSummary({ passed: true, viewports: [desktop, mobile] }),
    'desktop headers=4 split=0 overflow=0px\nmobile headers=3 split=1 overflow=0px');
});

test('missing mobile evidence cannot support a review summary', () => {
  assert.equal(layoutSummary({ passed: true, viewports: [desktop] }), '');
});

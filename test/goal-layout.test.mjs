import test from 'node:test';
import assert from 'node:assert/strict';
import { goalBrowserEvidence, recordLayout } from '../lib/goal-layout.mjs';

test('layout evidence keeps only bounded numeric observations from passing viewport checks', () => {
  const layout = [];
  const sample = {
    overflow: 4,
    tables: 1,
    headers: 3,
    splitWords: 1,
    outsideCells: 1,
    outsideViewport: 0,
    truncated: 0,
    pageText: 'never retain this'
  };
  for (const value of [-1, 1.3, 1e15, Infinity, null, '0']) recordLayout(layout, { ...sample, overflow: value }, 1);
  recordLayout(layout, sample, 2);
  assert.equal(layout.length, 1);
  assert.ok(!JSON.stringify(layout).includes(sample.pageText));
  const viewports = [
    { name: 'desktop', passed: true, width: 1280, height: 800 },
    { name: 'mobile', passed: true, width: 390, height: 844, layout }
  ];
  const browser = { kind: 'browser-ui', passed: true, viewports, checks: [{ viewport: 'mobile', passed: true }] };
  const evidence = () => goalBrowserEvidence({ passed: true, checks: [browser] });
  assert.match(evidence(), /maximum page overflow 4px/);
  assert.match(evidence(), /words split across lines 1/);
  assert.doesNotMatch(evidence(), /never retain/);
  assert.equal(goalBrowserEvidence({ passed: false, checks: [browser] }), '');
  viewports[1].passed = false;
  assert.equal(evidence(), '');
  viewports.pop();
  assert.equal(evidence(), '');
});

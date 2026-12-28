import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutSummary } from '../src/summary.js';

const sample = (headers, splitWords, overflow) => ({ headers, splitWords, overflow });
const view = (name, ...layout) => ({ name, passed: true, layout });
const report = (...viewports) => ({ passed: true, viewports });
const desktop = view('desktop', sample(5, 0, 0));
const mobile = view('mobile', sample(4, 1, 0));

test('peaks are independent within each viewport, even if a later state looks fine', () => {
  const input = report(
    view('mobile', sample(3, 2, 0), sample(0, 0, 28), sample(6, 0, 0)),
    view('desktop', sample(9, 0, 12), sample(8, 0, 0))
  );
  const before = structuredClone(input);
  assert.equal(layoutSummary(input),
    'desktop headers=9 split=0 overflow=12px\nmobile headers=6 split=2 overflow=28px');
  assert.deepEqual(input, before);
});

test('no sampled headers is distinct from observed headers without split words', () => {
  assert.equal(layoutSummary(report(desktop, view('mobile', sample(0, 0, 10)))),
    'desktop headers=5 split=0 overflow=0px\nmobile headers=0 split=n/a overflow=10px');
});

test('untrusted text and maximum input sizes do not expand the summary', () => {
  const text = 'Unverified page content\n'.repeat(1000);
  const layout = Array(64).fill({ ...sample(9999, 9999, 9999), heading: text, text });
  const result = layoutSummary(report({ ...desktop, layout, title: text }, { ...mobile, layout, error: text }));
  assert.ok(result.length < 128);
  assert.equal(result,
    'desktop headers=9999 split=9999 overflow=9999px\nmobile headers=9999 split=9999 overflow=9999px');
});

test('incomplete or failed evidence never results in a partial success summary', () => {
  for (const input of [
    null, {}, { viewports: [desktop, mobile] }, { ...report(desktop, mobile), passed: false },
    report(mobile), report(desktop, desktop), report(desktop, mobile, mobile),
    report({ ...desktop, passed: false }, mobile), report(desktop, { ...mobile, passed: 'true' }),
    report(desktop, null), report(desktop, view('mobile')), report(desktop, { ...mobile, layout: Array(65).fill(sample(1, 0, 0)) })
  ]) assert.equal(layoutSummary(input), '');
});

test('one corrupt sample invalidates the entire report without numeric coercion', () => {
  for (const bad of [null, {}, sample(0, 1, 0), sample(-1, 0, 0), sample(1, 0.5, 0),
    sample(1, '1', 0), sample(1, 0, NaN), sample(2, 0, 10000), sample(3, 0, '0px')])
    assert.equal(layoutSummary(report(desktop, view('mobile', sample(2, 0, 0), bad))), '');
});

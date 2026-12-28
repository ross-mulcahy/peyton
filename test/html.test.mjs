import test from 'node:test';
import assert from 'node:assert/strict';
import { html, raw, escapeHtml } from '../public/html.js';
import { createRunRecord } from '../public/run-record.js';

test('html escapes interpolations and composes nested templates', () => {
  const name = '<img src=x onerror=alert(1)> & "quotes"';
  assert.equal(String(html`<p title="${name}">${name}</p>`), `<p title="${escapeHtml(name)}">${escapeHtml(name)}</p>`);
  assert.equal(
    String(html`<ul>${['a', '<b>'].map(item => html`<li>${item}</li>`)}</ul>`),
    '<ul><li>a</li><li>&lt;b&gt;</li></ul>'
  );
  assert.equal(String(html`${null}${undefined}${false}${0}${''}`), '0');
  assert.equal(String(html`<div>${raw('<em>trusted</em>')}</div>`), '<div><em>trusted</em></div>');
  assert.equal(String(html`${"'"}`), '&#39;');
});

test('run records escape worker-supplied text', () => {
  const { runMarkup } = createRunRecord({
    waitingFor: new Map(),
    providerName: () => 'Codex',
    date: () => 'Dec 9'
  });
  const markup = runMarkup({
    id: 'r1',
    status: 'failed',
    type: 'execute',
    phaseName: '<script>phase</script>',
    provider: 'codex',
    startedAt: '2026-12-09T10:00:00.000Z',
    error: '<b>error</b>',
    result: { summary: '<i>summary</i>', deliverables: ['<u>file</u>'], questions: [] },
    events: [{ type: 'agent_message', text: '<script>event</script>', at: '2026-12-09T10:00:00.000Z' }],
    allowEdits: false,
    model: '',
    effort: 'low'
  });
  assert.equal(typeof markup, 'string');
  assert.doesNotMatch(markup, /<(script|b|i|u)>/);
  assert.match(markup, /&lt;script&gt;phase&lt;\/script&gt;/);
  assert.match(markup, /<p class="error">&lt;b&gt;error&lt;\/b&gt;<\/p>/);
  assert.match(markup, /Activity & usage \(1\)/);
  assert.doesNotMatch(markup, /<h3>Questions<\/h3>/);
});

test('NF-01: historical activity loads on expansion, retries after errors and renders as text', async () => {
  const { loadActivity, runMarkup } = createRunRecord({
    waitingFor: new Map(),
    providerName: () => 'Codex',
    date: () => 'Dec 9'
  });
  const markup = runMarkup({
    id: 'r1',
    type: 'execute',
    provider: 'codex',
    status: 'succeeded',
    events: [],
    deferredEvents: 1
  });
  assert.match(String(markup), /data-run-activity="r1"/);
  const pre = { textContent: '' },
    panel = { open: false, dataset: { runActivity: 'r1' }, querySelector: () => pre };
  let calls = 0;
  const api = async (path, body, method) => {
    calls++;
    assert.equal(path, '/api/runs/r1/activity');
    assert.equal(method, 'GET');
    if (calls === 1) throw Error('offline');
    return { events: [{ type: 'agent_message', text: '<b>text</b>' }] };
  };
  await loadActivity(panel, api);
  assert.equal(calls, 0);
  panel.open = true;
  await loadActivity(panel, api);
  assert.match(pre.textContent, /retry/);
  await Promise.all([loadActivity(panel, api), loadActivity(panel, api)]);
  await loadActivity(panel, api);
  assert.equal(calls, 2);
  assert.equal(pre.textContent, '[Dec 9] agent_message: <b>text</b>');
});

// Runs in the disposable Chrome context after an assertion. Only counts
// leave the page. These are review observations, never a substitute for the
// product's actual checks or a reason to grant access.
export function layoutSample() {
  const page = globalThis.document;
  const root = page.documentElement;
  const width = root.clientWidth;
  const sample = {
    overflow: Math.max(0, root.scrollWidth - width),
    tables: 0,
    headers: 0,
    splitWords: 0,
    outsideCells: 0,
    outsideViewport: 0,
    truncated: 0
  };
  const labels = page.querySelectorAll('thead th, th[scope="col"], [role="columnheader"]');
  const tables = new Set();
  if (labels.length > 64) sample.truncated++;
  for (let i = 0; i < Math.min(labels.length, 64); i++) {
    const cell = labels[i];
    const rect = cell.getBoundingClientRect();
    if (!rect.width || !rect.height || globalThis.getComputedStyle(cell).visibility !== 'visible') continue;
    const table = cell.closest('table, [role="table"], [role="grid"]');
    if (table) tables.add(table);
    sample.headers++;
    if (rect.left < -1 || rect.right > width + 1) sample.outsideViewport++;
    const walker = page.createTreeWalker(cell, 4);
    let remaining = 160;
    const range = page.createRange();
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const data = text.nodeValue ?? '';
      if (data.length > remaining) {
        sample.truncated++;
        break;
      }
      remaining -= data.length + 1;
      for (const token of data.matchAll(/\S+/gu)) {
        range.setStart(text, token.index);
        range.setEnd(text, token.index + token[0].length);
        const boxes = Array.from(range.getClientRects()).filter(box => box.width > 0);
        if (boxes.some(box => Math.abs(box.top - boxes[0].top) > 1)) sample.splitWords++;
        if (
          boxes.some(
            box =>
              box.right > rect.right + 1 ||
              box.left < rect.left - 1 ||
              box.top < rect.top - 1 ||
              box.bottom > rect.bottom + 1
          )
        )
          sample.outsideCells++;
      }
    }
  }
  sample.tables = tables.size;
  return sample;
}

const keys = ['overflow', 'tables', 'headers', 'splitWords', 'outsideCells', 'outsideViewport', 'truncated'];
export function recordLayout(samples, raw, step) {
  if (!keys.every(k => Number.isSafeInteger(raw?.[k]) && raw[k] >= 0 && raw[k] <= 10000000)) return;
  samples.push({ step, ...Object.fromEntries(keys.map(k => [k, raw[k]])) });
}

export function goalBrowserEvidence(report) {
  const browser = report?.checks?.find(c => c.kind === 'browser-ui' && c.passed);
  if (!report?.passed || !browser?.viewports?.length) return '';
  const rows = [];
  for (const name of ['desktop', 'mobile']) {
    const v = browser.viewports.find(item => item.name === name && item.passed);
    if (!v || !Number.isSafeInteger(v.width) || !Number.isSafeInteger(v.height)) return '';
    const samples = Array.isArray(v.layout)
      ? v.layout
          .slice(0, 40)
          .filter(s => Number.isSafeInteger(s?.step) && keys.every(k => Number.isSafeInteger(s[k]) && s[k] >= 0))
      : [];
    const steps = browser.checks?.filter(c => c.viewport === name && c.passed).length ?? 0;
    let summary = name + ' ' + v.width + '×' + v.height + ' passed ' + steps + ' browser steps';
    if (samples.length) {
      const max = key => Math.max(...samples.map(s => s[key]));
      summary += '; ' + samples.length + ' sampled assertions, maximum page overflow ' + max('overflow') + 'px';
      const tables = samples.filter(s => s.headers);
      if (tables.length)
        summary +=
          '; column headers observed at step(s) ' +
          tables.map(s => s.step).join(',') +
          ', peak visible headers ' +
          max('headers') +
          ', words split across lines ' +
          max('splitWords') +
          ', words outside cells ' +
          max('outsideCells') +
          ', headers outside viewport ' +
          max('outsideViewport') +
          ', truncated samples ' +
          samples.filter(s => s.truncated).length;
    }
    rows.push(summary);
  }
  return (
    'Chrome on the checked web build (peyton.browser.json). ' +
    rows.join('. ') +
    '. Measurements cover sampled states only. '
  );
}

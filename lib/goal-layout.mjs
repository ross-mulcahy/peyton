// Runs in the disposable Chrome context after an assertion. Only counts
// leave the page. These are review observations, never a substitute for the
// product's actual checks or a reason to grant access.
export async function layoutSample() {
  const page = globalThis.document;
  await page.fonts.ready;
  const root = page.documentElement;
  const width = root.clientWidth;
  const sample = {
    overflow: Math.max(0, root.scrollWidth - width),
    tables: 0,
    headers: 0,
    splitWords: 0,
    outsideCells: 0,
    outsideViewport: 0,
    truncated: 0,
    search: []
  };
  // Page overflow alone cannot detect an ellipsized search hint. Compare
  // the empty field's content box with its rendered placeholder advance.
  const fields = page.querySelectorAll(
    'input[type="search"]:placeholder-shown, input[role="searchbox"]:placeholder-shown'
  );
  if (fields.length > 16) sample.truncated++;
  const context = fields.length && page.createElement('canvas').getContext('2d');
  for (let i = 0; context && i < Math.min(fields.length, 16); i++) {
    const field = /** @type {HTMLInputElement} */ (fields[i]);
    const rect = field.getBoundingClientRect();
    const style = globalThis.getComputedStyle(field);
    const hint = globalThis.getComputedStyle(field, '::placeholder');
    if (
      !rect.width ||
      !rect.height ||
      !field.placeholder ||
      style.visibility !== 'visible' ||
      hint.visibility !== 'visible' ||
      !Number(hint.opacity) ||
      !field.checkVisibility({ opacityProperty: true })
    )
      continue;
    if (
      field.placeholder.length > 256 ||
      !hint.font ||
      hint.textTransform !== 'none' ||
      !style.textIndent.endsWith('px')
    ) {
      sample.truncated++;
      continue;
    }
    context.font = hint.font;
    context.letterSpacing = hint.letterSpacing === 'normal' ? '0px' : hint.letterSpacing;
    context.wordSpacing = hint.wordSpacing === 'normal' ? '0px' : hint.wordSpacing;
    const space =
      field.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight) -
      Math.abs(parseFloat(style.textIndent));
    sample.search.push({
      textWidth: Math.ceil(context.measureText(field.placeholder).width),
      available: Math.max(0, Math.floor(space)),
      outside: Number(rect.left < -1 || rect.right > width + 1),
      scroll: Math.abs(Math.round(field.scrollLeft))
    });
  }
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
const fieldKeys = ['textWidth', 'available', 'outside', 'scroll'];
const validField = field =>
  fieldKeys.every(k => Number.isSafeInteger(field?.[k]) && field[k] >= 0 && field[k] <= 10000000);
export function recordLayout(samples, raw, step, narrow = false) {
  if (!keys.every(k => Number.isSafeInteger(raw?.[k]) && raw[k] >= 0 && raw[k] <= 10000000)) return;
  const search = Array.isArray(raw.search)
    ? raw.search
        .slice(0, 16)
        .filter(validField)
        .map(field => Object.fromEntries(fieldKeys.map(k => [k, field[k]])))
    : [];
  samples.push({
    step,
    ...Object.fromEntries(keys.map(k => [k, raw[k]])),
    ...(search.length ? { search } : {}),
    ...(narrow ? { narrow: true } : {})
  });
}

function searchEvidence(samples, width) {
  const fields = samples.flatMap(s => (Array.isArray(s.search) ? s.search.slice(0, 16).filter(validField) : []));
  if (!fields.length) return '';
  const margin = field => field.available - field.textWidth;
  const worst = fields.reduce((a, b) => (margin(a) <= margin(b) ? a : b));
  return (
    '; ' +
    width +
    'px empty search placeholder samples ' +
    fields.length +
    ', tightest measured text ' +
    worst.textWidth +
    'px in ' +
    worst.available +
    'px content width, over-width ' +
    fields.filter(f => margin(f) < 0).length +
    ', outside viewport ' +
    fields.filter(f => f.outside).length +
    ', horizontally scrolled ' +
    fields.filter(f => f.scroll).length
  );
}

export function goalBrowserEvidence(report) {
  const browser = report?.checks?.find(c => c.kind === 'browser-ui' && c.passed);
  if (!report?.passed || !browser?.viewports?.length) return '';
  const rows = [];
  for (const name of ['desktop', 'mobile']) {
    const v = browser.viewports.find(item => item.name === name && item.passed);
    if (!v || !Number.isSafeInteger(v.width) || !Number.isSafeInteger(v.height)) return '';
    const recorded = Array.isArray(v.layout)
      ? v.layout
          .slice(0, 41)
          .filter(s => Number.isSafeInteger(s?.step) && keys.every(k => Number.isSafeInteger(s[k]) && s[k] >= 0))
      : [];
    const samples = recorded.filter(s => !s.narrow);
    const steps = browser.checks?.filter(c => c.viewport === name && c.passed).length ?? 0;
    let summary = name + ' ' + v.width + '×' + v.height + ' passed ' + steps + ' browser steps';
    if (Number.isSafeInteger(v.outcomeStep) && v.outcomeStep > 0 && v.outcomeStep <= steps)
      summary += '; a visible outcome changed at step ' + v.outcomeStep;
    if (samples.length) {
      const max = key => Math.max(...samples.map(s => s[key]));
      summary += '; ' + samples.length + ' sampled assertions, maximum page overflow ' + max('overflow') + 'px';
      summary += searchEvidence(samples, v.width);
      const narrow = recorded.filter(s => s.narrow === true);
      if (narrow.length)
        summary +=
          '; 320px resize at step ' +
          narrow[0].step +
          ', page overflow ' +
          narrow[0].overflow +
          'px' +
          searchEvidence(narrow, 320);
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

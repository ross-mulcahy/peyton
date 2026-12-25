const count = n => Number.isInteger(n) && n >= 0 && n <= 9999;

export function layoutSummary(report) {
  const views = report?.viewports;
  if (report?.passed !== true || !Array.isArray(views) || views.length !== 2) return '';
  const lines = [];
  for (const name of ['desktop', 'mobile']) {
    const view = views.find(v => v?.name === name);
    const samples = view?.layout;
    if (view?.passed !== true || !Array.isArray(samples) || !samples.length || samples.length > 64) return '';
    let headers = 0, split = 0, overflow = 0;
    for (const sample of samples) {
      if (!count(sample?.headers) || !count(sample.splitWords) || !count(sample.overflow)) return '';
      if (!sample.headers && sample.splitWords) return '';
      headers = Math.max(headers, sample.headers);
      split = Math.max(split, sample.splitWords);
      overflow = Math.max(overflow, sample.overflow);
    }
    lines.push(name + ' headers=' + headers + ' split=' + (headers ? split : 'n/a') + ' overflow=' + overflow + 'px');
  }
  return lines.join('\n');
}

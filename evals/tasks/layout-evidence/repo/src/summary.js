export function layoutSummary(report) {
  return report.viewports.filter(view => view.passed).length + ' viewport checks passed';
}

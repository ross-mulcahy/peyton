export function joinTests(dependencies, receipts, inherited = 0) {
  const done = receipts.filter(row => row.passed && dependencies.includes(row.id));
  return {
    dependencies: done.map(row => row.id),
    minimumTests: done.reduce((total, row) => total + row.tests, inherited)
  };
}

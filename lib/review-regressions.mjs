// Review text is untrusted. It may identify an existing host test, never
// supply code, a command, an expected value, or a filename to run.
export const regressionKey = projectId => 'review-regressions:' + projectId;

export function savedRegressions(store, project) {
  return (
    store.all('local_settings').find(r => r.id === regressionKey(project.id) && r.folder === project.path)?.cases ?? []
  );
}

export function reproducedCases(qa) {
  return qa.rows
    .filter(
      row =>
        row.level < 3 &&
        row.status === 'failed' &&
        row.reproduced &&
        row.source !== 'Approved file' &&
        qa.replay?.observations.some(
          o => o.id === row.id && o.states.length === 3 && o.states.every(s => s === 'failed')
        )
    )
    .map(row => ({ id: row.id, title: row.title, terms: row.reviewTerms ?? [] }));
}

export function matchFindings(review, candidates) {
  const bindings = [];
  for (const [index, finding] of (review.findings ?? []).entries()) {
    if (!['blocker', 'major'].includes(finding.severity)) continue;
    const body =
      ' ' +
      [finding.issue, finding.breaks, finding.fix]
        .join(' ')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, ' ') +
      ' ';
    const hit = term => {
      const key = term
        ?.toLowerCase()
        .replace(/[^a-z0-9-]+/g, ' ')
        .trim();
      return key?.length >= 4 && body.includes(' ' + key + ' ');
    };
    const matches = candidates.filter(c => hit(c.id) || hit(c.title) || c.terms.some(hit));
    if (matches.length === 1) bindings.push({ index, caseId: matches[0].id });
  }
  return bindings;
}

export function retainRegressions(store, project, ticket, reviewId, checkId, bindings) {
  if (!bindings.length) return;
  const prior = savedRegressions(store, project);
  const cases = new Map(prior.map(c => [c.caseId, c]));
  for (const { caseId, index } of bindings)
    if (!cases.has(caseId))
      cases.set(caseId, { caseId, index, reviewId, checkId, ticketId: ticket.id, revision: ticket.revision });
  store.put('local_settings', {
    id: regressionKey(project.id),
    folder: project.path,
    projectId: project.id,
    cases: [...cases.values()]
  });
}

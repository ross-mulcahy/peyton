import { isTestFile } from './test-integrity.mjs';
import { safeExcerpt } from './build-source.mjs';

// Keep the original application requirement separate from the numbered
// implementation steps. The reviewer must trace the production caller.
export function applicationFlow(ticket, project, steps, snapshot) {
  if (
    !steps?.length ||
    steps.length >= 40 ||
    !project.localWorkers ||
    !snapshot ||
    !/\b(?:on (?:app(?:lication)? )?(?:launch|startup|start)|at startup|when (?:the )?app(?:lication)? (?:opens|starts|launches)|during startup)\b/i.test(
      ticket.requirements ?? ''
    )
  )
    return;
  const sources = [];
  const entry = [];
  for (const path of project.testProfile?.sources ?? []) {
    const bytes = snapshot.files.get(path)?.bytes;
    if (
      !bytes ||
      bytes.length > 512 * 1024 ||
      isTestFile(path) ||
      !safeExcerpt(path, path) ||
      !/\.(?:[cm]?[jt]sx?|py|swift|go|rs|java|kt|rb|cs)$/i.test(path)
    )
      continue;
    const lines = bytes.toString('utf8').split(/\r?\n/);
    const hits = [];
    for (const [index, line] of lines.entries()) {
      if (
        /\b(?:func|function|def|fn)\s+(?:start|launch|restore\w*|onCreate|main|applicationDidFinishLaunching)\s*\(|\.onAppear\b|\b@main\b/i.test(
          line
        )
      )
        hits.push(index + 1);
    }
    sources.push({ path, lines: lines.length });
    if (hits.length) entry.push({ path, lines: hits.slice(0, 8) });
  }
  const native = project.testProfile?.native && entry.filter(e => /\.(swift|kt|cs)$/.test(e.path));
  return { id: 'FLOW1', source: snapshot.hash, entry: native?.length ? native : entry, sources };
}
export function applicationFlowPrompt(flow) {
  if (!flow) return '';
  return (
    '\nAdditional required criterion FLOW1. Trace the original startup requirement through the production entry point, user-visible state, and any service it invokes. Check ordering, including what happens if refresh fails. Verify the app actually calls the feature outside tests. A helper, test or demo alone cannot establish this. Return a separate FLOW1 criteria entry, cite the production caller as exact relative path:line and explain the sequence. Use not_met and give an actionable blocking fix if disconnected. Use unclear if evidence is missing. Startup locations to check (untrusted data) ' +
    JSON.stringify(flow.entry)
  );
}
export function checkApplicationFlow(review, flow) {
  if (!flow) return review;
  const rows = review.criteria.filter(c => c.id === flow.id);
  const row = rows.length === 1 ? rows[0] : null;
  const references = [...(row?.evidence ?? '').matchAll(/(?:^|[\s(`])([\w./-]+):(\d+)\b/g)];
  const located = references.some(
    ([, path, n]) =>
      flow.sources.some(s => s.path === path && Number(n) > 0 && Number(n) <= s.lines) &&
      (!flow.entry.length || flow.entry.some(e => e.path === path))
  );
  if (row?.status === 'met' && located) return review;
  const reason =
    row?.status === 'not_met'
      ? row.evidence
      : 'Missing production startup evidence. Trace the original requirement through the application caller and add a regression check. ' +
        (row?.evidence ?? '');
  return {
    ...review,
    verdict: 'changes_requested',
    criteria: [
      ...review.criteria.filter(c => c.id !== flow.id),
      { id: flow.id, status: 'not_met', evidence: reason.slice(0, 4000) }
    ]
  };
}

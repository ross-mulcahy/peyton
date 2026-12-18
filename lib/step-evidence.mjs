import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { stepCriteria, stepIds } from './build-steps.mjs';

// No paths, file contents or names are retained. The receipt only describes
// files left in the sandbox output (including its isolated home) at exit.
export async function inspectSmokeOutput(root) {
  try {
    let count = 0;
    const pending = [root];
    while (pending.length) {
      const dir = pending.pop();
      if ((await realpath(dir)) !== dir) return;
      const entries = await readdir(dir, { withFileTypes: true });
      if ((count += entries.length) > 4096) return;
      for (const e of entries) {
        if (e.isDirectory()) pending.push(join(dir, e.name));
        else if (!e.isFile()) return;
        else if (/cache|\.(?:sqlite3?|db)(?:$|[-.])/i.test(e.name)) return { cacheOrDatabaseFiles: true };
      }
    }
    return { cacheOrDatabaseFiles: false };
  } catch {
    return;
  }
}
const plain = s =>
  s
    .trim()
    .replace(/^\d+[.)]\s+/, '')
    .replace(/[.]$/, '')
    .toLowerCase();
function nativeProof(criterion, report) {
  const c = report.checks.find(c => c.kind === 'native-smoke' && c.passed && c.nativeBuild);
  if (
    !c ||
    !Array.isArray(c.details) ||
    !c.details.length ||
    c.details.some(d => d.passed !== true || typeof d.name !== 'string')
  )
    return;
  const item = plain(criterion);
  const title = item.replace(/^native smoke(?: test)?\s*[:–-]\s*/, '');
  if (title === item || !title) return;
  if (c.details.some(d => plain(d.name) === title)) return 'native-assertion';
  // This is a local observation for independent review. It does not prove
  // absence of transient writes or absence outside the sandbox.
  const expectation = title.match(
    /^([\w -]{3,48}) (?:is unaffected|still works|works) and (?:creates|leaves) no (?:cache|database) files?$/
  );
  if (
    expectation &&
    c.outputObservation?.cacheOrDatabaseFiles === false &&
    c.details.some(d => plain(d.name).startsWith(expectation[1] + ' '))
  )
    return 'native-output';
}

// Assess only explicit mappings or narrowly observable native assertions.
// Test counts alone never allow one edit to cover another item.
export function stepEvidence(build, report, start) {
  const { ticket, project } = build.context ?? {};
  const profile = project?.testProfile;
  if (
    !ticket ||
    !profile ||
    !report?.passed ||
    !report.checks?.length ||
    !/^[a-f0-9]{64}$/.test(report.managedSource) ||
    report.checks.some(c => !c.passed) ||
    !project.localWorkers ||
    !build.unit ||
    build.unit.repair
  )
    return [];
  const ids = stepIds(ticket, profile),
    criteria = stepCriteria(ticket, profile);
  if (ids.length !== build.unit.total || ids[build.unit.index] !== build.unit.id) return [];
  const results = [];
  for (let i = start; i < ids.length; i++) {
    const criterion = criteria[i];
    if (/\b(?:manual(?:ly)?|live|owner|real account|production|external)\b/i.test(criterion)) break;
    const names = profile.acceptanceChecks?.find(r => r.criterion === criterion)?.checks;
    const method = names?.length
      ? names.every(name =>
          report.checks.some(
            c => c.kind === 'test' && c.name === name && c.tests?.status === 'observed' && c.tests.count > 0
          )
        )
        ? 'mapped-test'
        : null
      : nativeProof(criterion, report);
    if (!method) break;
    results.push({ id: ids[i], method });
  }
  return results;
}

// A held no-edit investigation may predate automatic evidence batching.
// Re-run the exact checkpoint before routing directly to review or later work.
export function evidenceResume(history, worker) {
  const parent = history.find(r => r.id === worker.unit?.parentId);
  const check = history.at(-2);
  if (
    !parent?.unit ||
    !worker.unit?.sha ||
    worker.unit.repair ||
    worker.unit.key !== parent.unit.key ||
    worker.sourceCheckpoint?.changed !== false ||
    worker.unit.sha !== worker.sourceCheckpoint.sha ||
    parent.sourceCheckpoint?.sha !== worker.unit.sha ||
    !parent.sourceCheckpoint.changed ||
    check?.type !== 'verification' ||
    check.status !== 'succeeded' ||
    check.postBuild?.buildRunId !== parent.id ||
    check.postBuild.checkpoint?.sha !== worker.unit.sha ||
    check.unitProgress?.sha !== worker.unit.sha ||
    check.unitProgress.passed?.length !== worker.unit.index ||
    ![parent, check].every(
      r =>
        r.phaseId === worker.phaseId &&
        r.ticketId === worker.ticketId &&
        r.projectId === worker.projectId &&
        r.revision === worker.revision &&
        r.context?.project?.path === worker.context.project.path &&
        r.context.ticket?.acceptance === worker.context.ticket.acceptance &&
        r.context.ticket?.requirements === worker.context.ticket.requirements
    )
  )
    return;
  const matched = stepEvidence(parent, check.report, worker.unit.index);
  if (matched.length) return { parentId: parent.id, checkId: check.id, matched };
}

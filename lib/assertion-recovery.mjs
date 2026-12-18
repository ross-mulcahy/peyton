import { createHash } from 'node:crypto';
import { isTestFile } from './test-integrity.mjs';

// A traceback nominates a statement for replay. Never store its operands,
// exception text or absolute path in the recovery plan.
export function assertionSite(failed, name) {
  const detail = failed?.failure;
  if (
    failed?.kind !== 'test' ||
    failed.passed !== false ||
    detail?.cause !== 'assertion failed' ||
    detail.failures !== 1 ||
    detail.errors !== 0 ||
    detail.total !== failed.tests?.count ||
    detail.tests?.length !== 1 ||
    detail.tests[0] !== name ||
    !/^test_\w{1,110}$/.test(name)
  )
    return;
  const matches = [
    ...String(failed.logTail ?? '')
      .slice(-1500)
      .matchAll(
        /^\s*File "(?:[^"\n]*\/)?(\w+\.py)", line (\d{1,6}), in (test_\w+)\r?\n[ \t]+(self\.assert\w+\([^\r\n]{1,400}\))\r?\nAssertionError(?:[:\r\n]|$)/gm
      )
  ];
  if (matches.length !== 1) return;
  const [, file, n, method, statement] = matches[0];
  if (method !== name || !isTestFile(file) || !detail.locations?.includes(file + ':' + n)) return;
  return { file, line: Number(n), digest: createHash('sha256').update(statement).digest('hex') };
}

export function supportsReplay(profile, failure) {
  return (
    /^test[_-]\w+\.py$/.test(failure?.site?.file ?? '') &&
    profile?.commands?.some(
      c =>
        c.kind === 'test' &&
        c.name === failure.name &&
        Array.isArray(c.argv) &&
        /^\/usr\/bin\/python3 (?:-B )?-m unittest(?: -v)?$/.test(c.argv.join(' '))
    )
  );
}

export function assertionRecovery(history, build, failed, name) {
  const prior = build.unitBudget?.failure;
  const proof = history.find(r => r.id === build.unitBudget?.checkId);
  const old = proof?.report?.checks?.find(c => !c.passed);
  const parent = history.find(r => r.id === build.unit?.parentId);
  if (
    !parent?.unit ||
    !proof ||
    proof.status !== 'failed' ||
    proof.type !== 'verification' ||
    proof.report?.passed !== false ||
    ![parent, proof].every(
      r =>
        r.ticketId === build.ticketId &&
        r.phaseId === build.phaseId &&
        r.revision === build.revision &&
        r.projectId === build.projectId &&
        r.queueId === build.queueId
    ) ||
    parent.unit.key !== build.unit.key ||
    parent.unit.index !== build.unit.index ||
    parent.unit.repair !== build.unit.repair ||
    proof.postBuild?.buildRunId !== parent.id ||
    proof.postBuild.checkpoint?.runId !== parent.id ||
    parent.sourceCheckpoint?.sha !== build.unit.sha ||
    proof.postBuild.checkpoint?.sha !== build.unit.sha ||
    build.sourceCheckpoint?.sha === build.unit.sha ||
    old?.name !== failed.name ||
    old.tests?.count !== prior.observed ||
    old.tests?.count !== failed.tests?.count ||
    proof.report.checks.filter(c => !c.passed).length !== 1
  )
    return;
  const from = assertionSite(old, name),
    to = assertionSite(failed, name);
  if (
    !from ||
    !to ||
    from.file !== to.file ||
    !supportsReplay(build.context?.project?.testProfile, { name: failed.name, site: to })
  )
    return;
  const visited = prior.assertion?.visited ?? [];
  if (visited.includes(to.digest)) return;
  const same = from.digest === to.digest;
  if (
    same &&
    (from.line !== to.line ||
      prior.assertion?.alternativeUsed ||
      !build.diagnosis?.reproduced ||
      build.diagnosis.sha !== build.unit.sha ||
      build.diagnosis.line !== from.line)
  )
    return;
  if (!same && to.line <= from.line) return;
  return {
    from,
    to,
    mode: same ? 'alternative' : 'advance',
    alternativeUsed: !!prior.assertion?.alternativeUsed || same,
    visited: same ? visited : [...visited, from.digest]
  };
}

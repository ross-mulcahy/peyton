import { supportsReplay } from './assertion-recovery.mjs';
import { isTestFile } from './test-integrity.mjs';
import { safeExcerpt } from './build-source.mjs';

// A production repair may remove a required field along with unintended
// fields. A failed control distinguishes an independent draft expectation
// from the assertions that actually exposed the bug.
export function contractConflict(history, build, check, base, detail) {
  const { production, tests, observed, name } = build.unitBudget.failure;
  const proof = build.diagnosis;
  const source = check.report.productionSource;
  const profile = build.context.project.testProfile;
  if (
    !production ||
    !proof?.reproduced ||
    proof.experiment !== 'extra-fields' ||
    proof.strategy !== 'production' ||
    proof.comparison !== 'residual' ||
    proof.residual?.length !== 1 ||
    !proof.affected?.length ||
    proof.sha !== build.unit.sha ||
    !source ||
    !proof.locations?.some(([path]) => path === source) ||
    !profile?.sources?.includes(source) ||
    !safeExcerpt(source, source) ||
    isTestFile(source) ||
    !build.unit.frozenTests?.[production.file] ||
    !supportsReplay(profile, { name, site: production }) ||
    base.kind !== 'test' ||
    base.name !== name ||
    observed !== base.observed ||
    detail.total !== observed ||
    detail.errors !== 0 ||
    detail.cause !== 'assertion failed' ||
    detail.failures !== base.tests.length ||
    base.tests.length < 2 ||
    tests?.length !== 1 ||
    base.tests.includes(tests[0]) ||
    !base.tests.every(id => /^test_\w+$/.test(id)) ||
    !/^test_\w+$/.test(tests[0]) ||
    !check.report.managedSource ||
    !build.unit.parentId
  )
    return;
  const previous = history.find(r => r.id === build.unitBudget.checkId);
  const parent = history.find(r => r.id === build.unit.parentId);
  const original = previous?.report?.checks?.find(c => !c.passed);
  if (
    !parent ||
    parent.sourceCheckpoint?.sha !== proof.sha ||
    previous?.status !== 'failed' ||
    previous.type !== 'verification' ||
    previous.postBuild?.buildRunId !== parent.id ||
    previous.postBuild.checkpoint?.sha !== proof.sha ||
    ![parent, previous].every(
      r =>
        r.ticketId === build.ticketId &&
        r.phaseId === build.phaseId &&
        r.projectId === build.projectId &&
        r.revision === build.revision
    ) ||
    original?.name !== name ||
    original.tests?.count !== observed ||
    original.failure?.tests?.length !== 1 ||
    original.failure.tests[0] !== tests[0] ||
    original.failure.failures !== proof.affected.length + 1 ||
    proof.affected.includes(proof.residual[0])
  )
    return;
  return {
    source,
    file: production.file,
    test: tests[0],
    protectedLines: proof.affected,
    line: proof.residual[0],
    parent: proof.sha
  };
}

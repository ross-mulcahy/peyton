import { connectorGrant, connectorUsageKey } from './app-connector.mjs';
import { blockingFindings, observationOnly } from './code-review.mjs';
import { checksAfterBuild } from './verification.mjs';

// Only host records feed this summary. Never copy a permission, path, sample,
// command output or worker narrative into the reviewer's verification facts.
const buildNumber = value => (/^\d{1,9}$/.test(String(value)) ? String(value) : null);
const sameTicket = (r, p, t) =>
  r.projectId === p.id && r.ticketId === t.id && r.revision === t.revision && !r.deletedAt;
const passed = (report, kind) => report?.checks?.find(c => c.kind === kind && c.passed === true);
const success = r => r?.type === 'verification' && r.status === 'succeeded' && r.report?.passed === true;

// Only transmit numeric counts that both parties supplied. The worker's
// prose stays private. An exit code by itself cannot establish a test count.
function matchingTestCounts(result, report) {
  const tests = report.checks[0]?.tests;
  if (
    report.checks[0]?.kind !== 'test' ||
    tests?.status !== 'observed' ||
    !Number.isSafeInteger(tests.count) ||
    tests.count < 1
  )
    return;
  const lines = [
    result.summary,
    ...(result.evidence?.criteria ?? []).filter(c => c.status === 'met').map(c => c.evidence)
  ];
  const counts = [];
  for (const text of lines) {
    if (typeof text !== 'string') continue;
    for (const sentence of text.split(/[.!?\n]+/)) {
      if (
        /\b(?:if|would|expected|example|not|never|should|could|previous|earlier|prior|simulate|mock)\b/i.test(sentence)
      )
        continue;
      const pass =
        /\b(\d+) (?:automated |node |unit )?(?:tests? )?passed\b|\bpassed (?:all )?(\d+) (?:automated |node |unit )?tests?\b/i.exec(
          sentence
        );
      const failures = [...sentence.matchAll(/\b(\d+|zero|no) (?:tests? )?(?:failures?|failed)\b/gi)];
      if (!pass || !failures.length) continue;
      if (failures.some(m => !/^0$|^zero$|^no$/i.test(m[1]))) return;
      counts.push(Number(pass[1] ?? pass[2]));
    }
  }
  if (counts.length && counts.every(n => n === tests.count)) return { passed: tests.count, failed: 0 };
}

// Confirm the worker reported the standard test run, without forwarding
// their summary, paths, output, or assertions to the independent reviewer.
// A loose shell substring match is not a receipt for running the suite.
export function privateTestReport(project, ticket, check, build) {
  if (
    !project?.privateApp ||
    project.autonomy !== 'L3' ||
    !ticket.objectiveId ||
    ticket.workCopy?.status !== 'active' ||
    project.workspace !== ticket.workspace ||
    project.id !== ticket.projectId ||
    !success(check) ||
    !sameTicket(check, project, ticket) ||
    !passed(check.report, 'test') ||
    !check.report.tree ||
    !check.postBuild?.buildRunId ||
    check.postBuild.buildRunId !== build?.id ||
    !sameTicket(build, project, ticket) ||
    check.phaseId !== build.phaseId ||
    build.type !== 'execute' ||
    build.status !== 'succeeded' ||
    build.provider !== ticket.provider ||
    build.context?.ticket?.objectiveId !== ticket.objectiveId ||
    build.context?.project?.workspace !== project.workspace ||
    build.context?.project?.path !== ticket.workCopy.path ||
    build.adoptedChange?.after !== check.report.tree ||
    !build.claimCheck?.passed ||
    build.result?.outcome !== 'completed' ||
    build.activityLedger?.truncated ||
    build.result?.evidence?.omittedCommands
  )
    return;
  const argv = project.testProfile?.commands?.[0]?.argv;
  if (argv?.length !== 2 || argv[1] !== '--test' || !/^(?:\/[a-zA-Z0-9._/-]+\/)?node$/.test(argv[0])) return;
  const commands = ['node --test', argv.join(' ')];
  const matched = build.result.evidence?.commandsRun?.some(
    c =>
      !c.truncated &&
      c.exitCode === 0 &&
      commands.includes(c.command) &&
      build.activityLedger?.commands?.some(
        r =>
          r.exitCode === 0 &&
          !r.truncated &&
          (r.command === c.command ||
            ['/bin/zsh', '/bin/bash', '/bin/sh'].some(shell => r.command === shell + " -lc '" + c.command + "'"))
      )
  );
  if (matched)
    return {
      workerTestReport: {
        command: 'node --test',
        reportedExitCode: 0,
        recordedExitCode: 0,
        reportedCounts: matchingTestCounts(build.result, check.report),
        independentChecksPassedOnSameCopy: true
      }
    };
}

// "check" must come from currentVerification on the exact ticket tree.
// A reconciled branch is always a different target, even with the same label.
export function hostEvidence(store, project, ticket, { check = null, copy = null } = {}) {
  if (project?.privateApp && project.autonomy === 'L3' && !copy && check?.postBuild?.buildRunId) {
    const build = store.where('runs', 'ticketId', ticket.id).find(r => r.id === check.postBuild.buildRunId);
    return privateTestReport(project, ticket, check, build);
  }
  if (
    !project ||
    project.autonomy !== 'L4' ||
    project.id !== ticket.projectId ||
    project.workspace !== ticket.workspace
  )
    return;
  const current = !copy && success(check) && sameTicket(check, project, ticket) ? check : null;
  const report = current?.report;
  const build = buildNumber(copy?.bundle?.build ?? passed(report, 'native-smoke')?.nativeBuild);
  const content = passed(report, 'inbox-content');
  const gate = ticket.appConnector;
  const qa = passed(report, 'independent-qa');
  if (!gate && !ticket.liveConfirmation && !content && !qa) return;
  const facts = {
    scope: copy ? 'reconciled copy' : 'ticket copy',
    ...(qa ? { independentRegressionChecks: 'passed' } : {}),
    build,
    inboxRendering: !!(content && build && buildNumber(content.nativeBuild) === build && content.state === 'rendered'),
    ownerObservationRequired: Boolean(
      ticket.liveConfirmation && (copy || ticket.liveConfirmation.status === 'awaiting_confirmation')
    )
  };
  if (!gate) return facts;
  const grant = connectorGrant(project, ticket);
  const bound = grant && grant.id === gate.grantId && gate.revision === ticket.revision;
  const used = bound && store.all('local_settings').find(r => r.id === connectorUsageKey(grant))?.operationId;
  const runs = store.where('runs', 'ticketId', ticket.id).filter(r => sameTicket(r, project, ticket));
  const prior = runs.findLast(
    r =>
      success(r) &&
      r.appConnector?.grantId === gate.grantId &&
      passed(r.report, 'app-connector') &&
      /^[0-9a-f]{64}$/.test(r.appConnector?.appHash ?? '') &&
      gate.revision === ticket.revision
  );
  const priorBuild = buildNumber(passed(prior?.report, 'app-connector')?.appBuild);
  const exact = Boolean(
    bound &&
    used &&
    current &&
    current.id === used &&
    prior?.id === current.id &&
    prior.appConnector.appHash === current.appConnector?.appHash &&
    gate.status === 'passed' &&
    build &&
    priorBuild === build &&
    passed(report, 'code-signing')?.identitySha1 === grant.appConnector.identitySha1
  );
  return {
    ...facts,
    connector: {
      enforcement:
        'Peyton launcher checks the owner grant, ticket, operation, signed app identity and destination before dispatch. It records consumption before sending the request. This covers the host path only.',
      authority: !bound ? 'unavailable' : used ? 'spent' : 'subject to preflight',
      currentOperation: exact ? 'passed' : 'unverified',
      historicalBuild: exact ? null : priorBuild,
      signedTarget: !!(
        !copy &&
        build &&
        bound &&
        passed(report, 'code-signing')?.identitySha1 === grant.appConnector.identitySha1
      )
    }
  };
}
export function reviewChecks(checks, facts) {
  return facts ? checks + '\nPeyton host evidence (separate from project checks) ' + JSON.stringify(facts) : checks;
}

const proofGap =
  /\b(?:unverified|unconfirmed|unclear|(?:check|test|result|evidence|receipt) (?:is )?missing|no (?:supplied |live |current |recorded |real |signed.in )*(?:check|proof|evidence|result|receipt|verification)|(?:missing|lack\w*) (?:\w+ ){0,3}(?:evidence|proof|receipt|verification)|(?:does not|cannot|do not|none of|not|doesn't) (?:\w+ ){0,4}(?:establish|demonstrate|prove|verify|verified|confirmed|shown|observed|tested)|(?:mock|demo|fixture)(?:s|ed)? (?:data|only))\b/i;
const external =
  /\b(?:live|real|signed.in|manual|production|grant|permission|authori[sz]\w*|consent|launcher|connector|owner observation)\b/i;
const correction =
  /\b(?:implement|patch|refactor|rewrite|modify|fix|remove|replace|prevent|correct the|change the|add (?:a |an )?(?:test|check|guard)|crash\w*|corrupt\w*|incorrect\w*|fails? to|loses|overwrit\w*|leak\w*)\b/i;
function evidenceFinding(f, facts) {
  const issue = String(f.issue ?? ''),
    fix = String(f.fix ?? '');
  // A request to substantiate an external enforcement boundary goes to
  // host verification. A reported bypass stays open for security review.
  if (
    facts?.connector &&
    !/\b(?:reproduced|demonstrably|confirmed bypass|successfully bypassed)\b/i.test(issue) &&
    /\b(?:provide|show|supply) evidence\b.*\b(?:launcher|host)\b/i.test(fix) &&
    /\b(?:grant|permission|authori[sz]\w*)\b/i.test(issue) &&
    /\b(?:supplied|shown|demonstrated|evidence)\b/i.test(issue)
  )
    return 'boundary';
  if (!external.test(issue + ' ' + fix) || !proofGap.test(issue) || correction.test(issue + ' ' + fix)) return 'repair';
  return 'proof';
}

export function verificationRoute(ticket, review, facts) {
  if (!review || !Array.isArray(review.criteria) || !Array.isArray(review.findings)) return;
  const blocking = blockingFindings(review);
  const kinds = blocking.map(f => evidenceFinding(f, facts));
  const unmet = review.criteria.filter(c => c.status === 'not_met');
  const boundary = kinds.includes('boundary');
  const observation = observationOnly(ticket, review);
  if (unmet.some(c => correction.test(c.evidence))) return;
  if (
    review.verdict === 'changes_requested' &&
    (!observation || blocking.some(f => correction.test(f.issue + ' ' + f.fix))) &&
    (!blocking.length || kinds.includes('repair') || unmet.some(c => !blocking.some(f => f.breaks === c.id)))
  )
    return;
  const connector = facts?.connector;
  const target = facts?.build ? 'Build ' + facts.build : 'The current copy';
  const gate = connector && connector.currentOperation !== 'passed';
  const unclear = review.criteria.some(
    c => c.status === 'unclear' && external.test(c.evidence) && proofGap.test(c.evidence)
  );
  if (!gate && !facts?.ownerObservationRequired && !unclear && review.verdict !== 'changes_requested') return;
  const detail = [
    connector?.historicalBuild &&
      'The earlier app check passed on Build ' + connector.historicalBuild + '. It does not cover this copy.',
    connector?.authority === 'spent' && 'The one-time permission was used.',
    facts?.inboxRendering && 'Rendering a real message does not verify a separate app action.',
    boundary && 'The launcher checks the grant and destination. Direct access outside that launcher still needs review.'
  ]
    .filter(Boolean)
    .join(' ');
  if (gate) {
    if (!connector.signedTarget)
      return {
        kind: 'signed-build',
        owner: 'Peyton',
        title: target + ' needs signed verification',
        next: 'Peyton must prepare and validate a signed copy before the live app check. No code retry or account access is running.',
        detail,
        boundary
      };
    if (connector.authority !== 'subject to preflight')
      return {
        kind: 'permission',
        owner: 'You',
        title: target + ' needs a new one-time permission',
        next: 'Review the exact app action and destination before allowing a live check. Peyton will recheck the signed build and permission before dispatch.',
        detail,
        boundary
      };
    return {
      kind: 'connector',
      owner: 'Peyton',
      title: target + ' needs the live app check',
      next: 'Peyton must verify the saved permission and signed target in a mission with live checks enabled.',
      detail,
      boundary
    };
  }
  if (boundary || connector?.currentOperation === 'passed')
    return {
      kind: 'boundary',
      owner: 'Peyton',
      title: 'Review the host and app evidence together',
      next: 'Compare the signed result with the review findings before changing code or repeating the operation.',
      detail,
      boundary
    };
  if (facts?.ownerObservationRequired)
    return {
      kind: 'observation',
      owner: 'You',
      title: 'Confirm the tested build',
      next: 'Record the requested observation on the exact build. Peyton will check the result before continuing.',
      detail
    };
  return {
    kind: 'verification',
    owner: 'Peyton',
    title: 'Evidence still needed for a live check',
    next: 'Verify the outstanding live criterion on this build. Another implementation attempt cannot supply the observation.',
    detail
  };
}

export const routeMessage = route => [route.title + '.', route.detail, route.next].filter(Boolean).join(' ');

// Do not dispatch a new builder for the same unresolved review. New work,
// a plan revision, or a fresh check invalidates this decision.
export function heldVerification(ticket, runs) {
  if (ticket.condition !== 'review_changes') return;
  const last = runs.findLast(
    r =>
      r.ticketId === ticket.id &&
      r.projectId === ticket.projectId &&
      r.revision === ticket.revision &&
      ['execute', 'verification', 'review'].includes(r.type)
  );
  if (
    last?.type === 'review' &&
    last.status === 'succeeded' &&
    !last.reviewOf?.workingCopy &&
    last.phaseId === ticket.phases.find(p => p.status !== 'completed')?.id
  )
    return last.verificationRoute;
}

// A pending review with no current host checks gets at most one local
// verification of this edit. Never retarget a pinned recovery or checkpoint.
export function localReviewCheck(project, ticket, phase, job, mission, history) {
  const pending = phase?.reviewPending;
  if (
    !pending ||
    pending.revision !== ticket.revision ||
    pending.checkpoint ||
    pending.recovered ||
    pending.host ||
    !pending.buildRunId ||
    !checksAfterBuild(project, phase, ticket) ||
    project.testProfile.browser?.url ||
    project.autonomy !== 'L4' ||
    project.isolation !== 'ticket' ||
    ticket.workCopy?.status !== 'active' ||
    ticket.workCopy.folder !== project.path ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    ticket.appConnector ||
    ticket.liveConfirmation ||
    ticket.executionBlocker ||
    project.testProfile.autoVerify === false ||
    phase.status === 'completed' ||
    phase.checksPending ||
    job.resumeRunId ||
    job.accessMode !== 'inherit' ||
    job.mode !== 'continue' ||
    job.pauseRequested ||
    job.manualPause ||
    mission?.status !== 'running' ||
    !job.missionId ||
    mission.level !== 'L4' ||
    mission.projectId !== project.id ||
    mission.runId !== job.missionId ||
    !mission.ticketIds.includes(ticket.id)
  )
    return;
  const build = history.findLast(r => r.type === 'execute' && r.ticketId === ticket.id);
  if (
    !build ||
    !sameTicket(build, project, ticket) ||
    pending.buildRunId !== build.id ||
    build.phaseId !== phase.id ||
    !build.allowEdits ||
    !ticket.workCopy.path ||
    ticket.workCopy.path === project.path ||
    build.context?.project?.path !== ticket.workCopy.path ||
    build.status !== 'succeeded'
  )
    return;
  if (history.some(r => r.postBuild?.buildRunId === build.id && r.postBuild.routed)) return;
  return {
    revision: ticket.revision,
    runId: build.id,
    reviewAfter: true,
    routed: true,
    ...(pending.backfill ? { backfill: true } : {})
  };
}

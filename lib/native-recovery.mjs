import { activeSigning } from './code-signing.mjs';
import { peytonRunsIt } from './execution-result.mjs';

// Worker text can narrow the evidence required. It never names a command,
// grants authority, or supplies a path to read.
export function nativeRequest(blocker) {
  const text = [blocker?.reason, blocker?.nextAction].join(' ');
  const files = [...new Set(text.match(/\b[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\.png\b/gi) ?? [])];
  const builds = [...new Set(Array.from(text.matchAll(/\bbuild\s+#?(\d+)\b/gi), m => m[1]))];
  return {
    files,
    builds,
    signed: /\b(?:signed (?:build|bundle|native)|signing identity|code signing|codesign)\b/i.test(text),
    unsupported: builds.length > 1 || /\bcross[- ]build|\bhost (?:logs|preferences)|\bcredential audit/i.test(text)
  };
}

export function nativeObstacle(project, ticket) {
  const profile = project.testProfile,
    blocker = ticket.executionBlocker;
  if (!peytonRunsIt(blocker)) return 'Requires an external capability.';
  if (
    !profile?.enabled ||
    !profile.native ||
    !profile.sources?.length ||
    (profile.ticketIds?.length && !profile.ticketIds.includes(ticket.id))
  )
    return 'Configure native verification with source tracking for this ticket.';
  if (!project.path || project.folderAccess?.mode !== 'read-write' || project.folderAccess.path !== project.path)
    return 'Approve project access for local test outputs.';
  const request = nativeRequest(blocker);
  if (request.unsupported)
    return 'This needs evidence beyond a single native run. Review the required access and checks.';
  if (request.signed && !activeSigning(project)) return 'Approve signing for this project folder first.';
  return '';
}

export function evidenceGap(blocker, evidence) {
  const { files, builds, signed, unsupported } = nativeRequest(blocker);
  const checks = evidence.report.checks;
  if (unsupported) return 'A single native check cannot verify this request.';
  const native = checks.find(c => c.kind === 'native-smoke' && c.passed);
  if (!native) return 'No passing native report was saved.';
  if (signed && !checks.some(c => c.kind === 'code-signing' && c.passed)) return 'No passing signing check was saved.';
  if (builds.length && native.nativeBuild !== builds[0])
    return 'Expected build ' + builds[0] + '. Received ' + (native.nativeBuild || 'no build number') + '.';
  const missing = files.filter(name => !evidence.artifacts.some(a => a.filename === 'native-' + name && a.bytes > 0));
  return missing.length ? 'Missing saved evidence · ' + missing.join(', ') : '';
}

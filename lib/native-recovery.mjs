import { activeSigning } from './code-signing.mjs';
import { peytonRunsIt } from './execution-result.mjs';

// Worker text can narrow the evidence required. It never names a command,
// grants authority, or supplies a path to read.
export function nativeRequest(blocker) {
  const text = [blocker?.reason, blocker?.nextAction].join(' ');
  const files = [...new Set(text.match(/\b[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\.png\b/gi) ?? [])];
  const builds = [...new Set(Array.from(text.matchAll(/\bbuild\s+#?(\d+)\b/gi), m => m[1]))];
  // A past report can explain why a new build is necessary. Preserve the
  // exact-build default for any ambiguity or an explicit numbered action.
  const historical =
    builds.length === 1 &&
    /\b(?:previous|earlier|saved|prior|last)\b[^.!?]*\b(?:report|verification|checks?)\b.*\bbuild\s+#?\d+\b[^.!?]*\b(?:predates?|before)\b[^.!?]*\b(?:source|changes?|edits?)\b/i.test(
      blocker?.reason ?? ''
    ) &&
    /^\s*(?:rebuild|build(?: and test)?)\s+(?:the )?(?:updated|changed|current|new)\s+(?:source|code|app)\b/i.test(
      blocker?.nextAction ?? ''
    ) &&
    !/\bbuild\s+#?\d+|\b(?:preserve|retain|reproduce|exact|without rebuilding|do not rebuild)\b/i.test(
      blocker.nextAction
    ) &&
    !/\b(?:preserve|retain|reproduce|exact|without rebuilding|do not rebuild)\b/i.test(blocker.reason)
      ? builds[0]
      : null;
  const recording =
    /\b(?:recordings?|video|record (?:the |a )?(?:screen|control|right|double|my|your|mouse|click|shortcut|interaction))\b/i.test(
      text
    );
  return {
    recording,
    desktop:
      recording ||
      /\b(?:screen ?recording|control[- ]click|right[- ]click|double[- ]click|keyboard shortcut|context menu|toolbar button)\b/i.test(
        text
      ),
    comparison: /\b(?:builds\s+\d+\s+(?:and|vs\.?|to)\s+\d+|before[- ]and[- ]after|negative control)\b/i.test(text),
    files,
    historical,
    builds: historical ? [] : builds,
    signed: /\b(?:signed (?:build|bundle|native)|signing identity|code signing|codesign)\b/i.test(text),
    unsupported: builds.length > 1 || /\bcross[- ]build|\bhost (?:logs|preferences)|\bcredential audit/i.test(text)
  };
}

export function desktopObstacle(request, profile) {
  if (request.recording || request.comparison)
    return 'Recording or cross-build comparison requires separate evidence. A single native smoke run cannot supply it.';
  if (request.desktop && !profile?.native?.desktop?.length)
    return 'Configure offline desktop interaction steps for this app before checking menus, clicks or shortcuts.';
  return '';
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
  const desktop = desktopObstacle(request, profile);
  if (desktop) return desktop;
  if (request.unsupported)
    return 'This needs evidence beyond a single native run. Review the required access and checks.';
  if (request.signed && !activeSigning(project)) return 'Approve signing for this project folder first.';
  return '';
}

export function evidenceGap(blocker, evidence) {
  const { files, builds, signed, unsupported, desktop, comparison, recording } = nativeRequest(blocker);
  const checks = evidence.report.checks;
  if (recording || comparison)
    return 'A single interaction trace cannot establish a recording or a comparison between builds.';
  if (unsupported) return 'A single native check cannot verify this request.';
  const native = checks.find(c => c.kind === 'native-smoke' && c.passed);
  if (!native) return 'No passing native report was saved.';
  if (signed && !checks.some(c => c.kind === 'code-signing' && c.passed)) return 'No passing signing check was saved.';
  const previous = nativeRequest(blocker).historical;
  if (previous && (!native.nativeBuild || previous === native.nativeBuild))
    return 'The updated source needs a distinct new native build.';
  if (builds.length && native.nativeBuild !== builds[0])
    return 'Expected build ' + builds[0] + '. Received ' + (native.nativeBuild || 'no build number') + '.';
  if (desktop) {
    const trace = checks.find(c => c.kind === 'desktop-interactions' && c.passed);
    if (!trace) return 'Desktop interaction evidence is required. Configure offline desktop steps for this app.';
  }
  const missing = files.filter(name => !evidence.artifacts.some(a => a.filename === 'native-' + name && a.bytes > 0));
  return missing.length ? 'Missing saved evidence · ' + missing.join(', ') : '';
}

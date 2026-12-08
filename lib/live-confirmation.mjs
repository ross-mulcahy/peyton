import { readFileSync, readdirSync, lstatSync, realpathSync } from 'node:fs';
import { resolve, relative, join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { fail, now, text } from './store.mjs';
export const liveWaiting = ticket => Boolean(ticket.liveConfirmation && ticket.liveConfirmation.status !== 'confirmed');
export function bundleIdentity(project, bundle) {
  if (
    typeof bundle !== 'string' ||
    isAbsolute(bundle) ||
    bundle.split(/[\\/]/).includes('..') ||
    !bundle.endsWith('.app')
  )
    throw fail('Use a project-relative .app bundle path.');
  const root = realpathSync(project.path),
    path = realpathSync(resolve(root, bundle));
  if (relative(root, path).startsWith('..') || isAbsolute(relative(root, path)))
    throw fail('The app must be inside the project folder.');
  const files = [];
  let bytes = 0;
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name),
        s = lstatSync(file);
      if (s.isSymbolicLink()) throw fail('Confirmation bundles cannot contain symlinks.');
      if (s.isDirectory()) walk(file);
      else {
        bytes += s.size;
        if (bytes > 64 * 1024 * 1024 || files.length >= 1000 || !s.isFile())
          throw fail('Confirmation bundle exceeds its limits.');
        files.push([relative(path, file), createHash('sha256').update(readFileSync(file)).digest('hex')]);
      }
    }
  }
  walk(path);
  const plist = readFileSync(join(path, 'Contents/Info.plist'), 'utf8');
  const value = key => plist.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`))?.[1];
  const version = value('CFBundleShortVersionString'),
    build = value('CFBundleVersion');
  if (!version || !build) throw fail('The bundle needs a version and build number.');
  return {
    version,
    build,
    label: `${version} · Build ${build}`,
    sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    path
  };
}
export function armLiveConfirmation(ticket, project, runId, pendingPhase = null) {
  const gate = ticket.liveConfirmation;
  if (!gate || !ticket.phases.every(p => p.status === 'completed' || p.id === pendingPhase?.id)) return;
  try {
    const artifact = bundleIdentity(project, gate.bundle);
    if (gate.status !== 'confirmed' || gate.artifact?.sha256 !== artifact.sha256)
      Object.assign(gate, {
        status: 'awaiting_confirmation',
        artifact,
        runId,
        phaseId: pendingPhase?.id ?? null,
        revision: ticket.revision,
        requestedAt: now(),
        error: ''
      });
  } catch {
    Object.assign(gate, {
      status: 'artifact_unavailable',
      error: 'The tested app bundle could not be identified. Re-verify a valid build before live confirmation.'
    });
  }
  if (liveWaiting(ticket)) {
    ticket.status = 'ready';
    ticket.condition = 'needs_input';
  }
}
export function assertLiveConfirmed(ticket, project) {
  const gate = ticket.liveConfirmation;
  if (!gate) return;
  if (
    gate.status !== 'confirmed' ||
    gate.revision !== ticket.revision ||
    bundleIdentity(project, gate.bundle).sha256 !== gate.artifact?.sha256
  )
    throw fail(
      `Live ${livePlan(gate).service} confirmation is required for this exact app build. Re-verify if the bundle changed.`,
      409
    );
}

// What the owner must observe on the exact build. Gates configured before
// checks became configurable carry no plan and keep the original Gmail checks.
export const legacyLivePlan = Object.freeze({
  service: 'Gmail',
  instructions:
    'Open the app below, check its version and build in About, sign in with Google, wait for the real Inbox to load, then click Refresh. Offline Demo does not count.',
  checks: [
    { id: 'inbox', question: 'Did the real Gmail Inbox load?' },
    { id: 'refresh', question: 'Did Refresh finish and show the Inbox without an error?' }
  ]
});
export const livePlan = gate => gate?.plan ?? legacyLivePlan;
export function normalizeLivePlan(input) {
  if (input === undefined || input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw fail('Describe the live checks as an object with service, instructions and checks.');
  const service = text(input.service, 'Service name', 80, true);
  const instructions = text(input.instructions ?? '', 'Instructions', 2000);
  if (!Array.isArray(input.checks) || !input.checks.length || input.checks.length > 6)
    throw fail('List 1–6 live checks for the owner to answer.');
  const checks = input.checks.map((check, index) => ({
    id: `check${index + 1}`,
    question: text(typeof check === 'string' ? check : check?.question, 'Live check', 200, true)
  }));
  return { service, instructions, checks };
}
// Reads yes/no answers for every check. Accepts `check-<id>` form fields and,
// for older clients, bare ids such as `inbox` and `refresh`.
export function liveResults(plan, body) {
  const results = Object.fromEntries(plan.checks.map(check => [check.id, body[`check-${check.id}`] ?? body[check.id]]));
  if (Object.values(results).some(value => !['yes', 'no'].includes(value)))
    throw fail('Answer every live check with yes or no.');
  return results;
}

import { verificationStamp, verifiedForDependents } from './autonomy.mjs';
import { blockers } from './planning.mjs';
import { compatibleReviews } from './integration-group.mjs';
import { fail, id } from './store.mjs';
import { bundleHash } from './desktop-recordings.mjs';
import { confined } from './verification.mjs';
import { basename, join } from 'node:path';
import { mkdir, cp, realpath, rm } from 'node:fs/promises';

// A prerequisite is a read-only input. It never joins the mission's editable
// ticket list or acquires new authority from its dependent.
export function candidateMembers(app, project, ticket, tickets) {
  if (
    project.autonomy !== 'L4' ||
    project.integration !== true ||
    project.isolation !== 'ticket' ||
    !ticket ||
    ticket.projectId !== project.id
  )
    return [];
  const missing = blockers(ticket, tickets);
  if (!missing.length || missing.length >= 20) return [];
  const selection = [...missing, ticket];
  const ordered = compatibleReviews(project, selection, tickets);
  if (ordered.length !== selection.length || ordered.at(-1)?.id !== ticket.id) return [];
  for (const t of ordered) {
    if (!verifiedForDependents(t) || t.condition || app.queue.current(t.id)) return [];
    const stamp = verificationStamp(t, app.store.where('runs', 'ticketId', t.id));
    if (!stamp || ['buildRunId', 'reviewRunId', 'checksRunId'].some(key => stamp[key] !== t.verified[key])) return [];
  }
  return ordered;
}

export async function assertCandidate(app, project, tickets) {
  const ordered = candidateMembers(app, project, tickets.at(-1), app.store.where('tickets', 'projectId', project.id));
  if (
    !ordered.length ||
    ordered.length !== tickets.length ||
    ordered.some((t, i) => t.id !== tickets[i].id || t.updatedAt !== tickets[i].updatedAt)
  )
    throw fail('A prerequisite or its review changed. Recheck the candidate.', 409);
  await app.sourceControl.assertReviewed(project, ordered);
}

export async function retainCandidate(dataDir, root, project, report, signed = false) {
  const executable = project.testProfile.native?.executable;
  const bundle = executable?.match(/^(.+\.app)\/Contents\/MacOS\/[^/]+$/)?.[1];
  if (!bundle) return;
  const build = report.checks.find(c => c.kind === 'native-smoke' && c.passed)?.nativeBuild;
  if (!build) throw fail('The candidate did not report a tested native build.', 409);
  const source = await confined(await realpath(root), signed ? basename(bundle) : bundle);
  if (
    signed &&
    !report.checks.some(c => c.kind === 'code-signing' && c.passed && c.signedPath === source && c.bundle === bundle)
  )
    throw fail('The tested signature does not match the retained app.', 409);
  const sha256 = await bundleHash(source);
  const data = await realpath(dataDir);
  await mkdir(join(data, 'integration-builds'), { recursive: true, mode: 0o700 });
  const parent = await confined(data, 'integration-builds');
  const key = id(),
    folder = join(parent, key),
    name = basename(bundle),
    target = join(folder, name);
  await mkdir(folder, { mode: 0o700 });
  try {
    await cp(source, target, { recursive: true, errorOnExist: true, force: false });
    if ((await bundleHash(target)) !== sha256) throw fail('Candidate changed while saving the build.', 409);
    return { key, name, sha256, build };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

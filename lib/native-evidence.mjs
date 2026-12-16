import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readArtifact } from './artifacts.mjs';
import { screenshotPNG } from './ticket-images.mjs';
import { activeSigning } from './code-signing.mjs';
import { evidenceGap, nativeRequest } from './native-recovery.mjs';

// The run is selected by passingChecks, never by an ID from a worker.
// Only local test artifacts for this exact ticket copy are eligible.
export function sameCheck(run, project, ticket) {
  if (
    !run ||
    run.type !== 'verification' ||
    run.status !== 'succeeded' ||
    !run.report?.passed ||
    run.appConnector ||
    run.ticketId !== ticket.id ||
    run.projectId !== project.id ||
    run.revision !== ticket.revision ||
    run.context?.project?.path !== project.path ||
    JSON.stringify(run.context.project.testProfile) !== JSON.stringify(project.testProfile)
  )
    return false;
  const signed = run.report.checks.find(c => c.kind === 'code-signing' && c.passed);
  const grant = activeSigning(project);
  return grant
    ? signed?.identitySha1 === grant.identitySha1 &&
        signed?.bundle === grant.bundle &&
        JSON.stringify(run.context.project.signing) === JSON.stringify(project.signing)
    : !signed;
}

export async function savedImages(dataDir, run, requested = []) {
  const valid = [];
  for (const a of (run.artifacts ?? []).slice(0, 48)) {
    if (
      a.mime !== 'image/png' ||
      a.path !== 'verification/' + a.filename ||
      !/^native-[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.png$/.test(a.filename)
    )
      continue;
    try {
      const { bytes } = await readArtifact(dataDir, run, a.id);
      if (bytes.length !== a.bytes) continue;
      const image = screenshotPNG(bytes);
      valid.push({ artifact: a, image });
    } catch {
      /* A missing or changed file is never presented as evidence. */
    }
  }
  return valid.sort(
    (a, b) =>
      Number(requested.includes(b.artifact.filename.slice(7))) -
      Number(requested.includes(a.artifact.filename.slice(7)))
  );
}

// A worker can ask for a view by name without knowing its PNG filename.
// Only rank already-verified frames. Descriptive matches never satisfy an
// exact-file requirement or authorize reuse of a previous check.
export function requestedFrames(valid, blocker) {
  const files = nativeRequest(blocker).files;
  if (files.length) return valid.filter(v => files.includes(v.artifact.filename.slice(7)));
  const words = text => new Set(text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []);
  const request = words([blocker?.reason, blocker?.nextAction].join(' '));
  const generic = new Set([
    'app',
    'build',
    'check',
    'demo',
    'file',
    'image',
    'native',
    'offline',
    'preview',
    'report',
    'screen',
    'screenshot',
    'test',
    'view'
  ]);
  const ranked = valid.map(frame => {
    const tokens = [...words(frame.artifact.filename.slice(7, -4))].filter(word => !generic.has(word));
    return { frame, score: tokens.filter(word => request.has(word)).length };
  });
  return ranked
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(item => item.frame);
}

export async function workerEvidence({ dataDir, checks, history, project, ticket, owner, images }) {
  const run = history.find(r => r.id === checks?.runId);
  if (!checks || !sameCheck(run, project, ticket)) return { checks: null, screenshots: owner, files: [] };
  const blocker =
    ticket.nativeHandoff?.runId === run.id ? ticket.nativeHandoff.blocker : run.capabilityRecovery?.previousBlocker;
  const valid = await savedImages(dataDir, run, nativeRequest(blocker).files);
  const chosen = images ? requestedFrames(valid, blocker).slice(0, Math.max(0, 3 - owner.length)) : [];
  const screenshots = [
    ...owner,
    ...chosen.map(({ artifact: a, image }) => ({
      id: a.id,
      filename: a.filename,
      caption: 'Peyton native check · build ' + checks.nativeBuild + ' · ' + a.filename,
      width: image.width,
      height: image.height,
      bytes: a.bytes,
      sha256: a.sha256,
      verificationRunId: run.id
    }))
  ];
  const attachments = valid
    .slice(0, 32)
    .map(({ artifact: a }) => ({ filename: a.filename, sha256: a.sha256, bytes: a.bytes }));
  // Include lightweight receipts for supplemental files. Their contents
  // stay local and never become worker instructions.
  for (const a of (run.artifacts ?? []).slice(0, 48)) {
    if (attachments.length >= 32) break;
    if (
      a.path !== 'verification/' + a.filename ||
      !/^native-[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.json$/.test(a.filename) ||
      a.filename === 'native-report.json'
    )
      continue;
    try {
      const { bytes } = await readArtifact(dataDir, run, a.id);
      if (bytes.length === a.bytes) attachments.push({ filename: a.filename, sha256: a.sha256, bytes: a.bytes });
    } catch {
      /* Ignore unavailable receipts. */
    }
  }
  return {
    checks: attachments.length ? { ...checks, attachments } : checks,
    screenshots,
    files: chosen.map(({ image }) => image.bytes)
  };
}

// Reuse the saved bytes only when all requested images are present, valid,
// and tied to the same passing build. Never borrow another ticket's bundle.
export async function reusableImages(dataDir, prior, blocker) {
  const request = nativeRequest(blocker);
  if (!request.files.length || request.desktop || evidenceGap(blocker, prior)) return [];
  const valid = await savedImages(dataDir, prior, request.files);
  return request.files.every(name => valid.some(v => v.artifact.filename === 'native-' + name)) ? valid : [];
}

export async function materializeImages(directory, files) {
  if (!files.length) return [];
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return Promise.all(
    files.map(async (bytes, i) => {
      const file = join(directory, 'verified-' + i + '.png');
      await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
      return file;
    })
  );
}

import { inspectQuality, qualityRequired, saveQuality } from './quality.mjs';
import { resolveChanges } from './conflict-resolution.mjs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scanFolder, workspaceChanges, workspacePaths } from './ticket-workspace.mjs';
import { hasWorkspace } from './ticket-folder.mjs';
import { confined, runVerification } from './verification.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { fail, now } from './store.mjs';
import { localCheckFailure } from './failure-scope.mjs';
import { checkGroup, compatibleReviews } from './integration-group.mjs';
import { assertUnblocked } from './planning.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
export function eligible(project, ticket) {
  const profile = project.testProfile;
  return (
    hasWorkspace(ticket) &&
    profile?.enabled &&
    profile.checkAfterBuild !== false &&
    (!profile.ticketIds?.length || profile.ticketIds.includes(ticket.id))
  );
}

// Construct the tree acceptance would produce. Never use another unaccepted copy as a base.
export async function candidate(project, ticket, dataDir, destination = '') {
  const folder = project.path;
  const ids = { projectId: project.id, ticketId: ticket.id, dataDir, folder };
  const { tree } = workspacePaths(dataDir, project.id, ticket.id, folder);
  if (
    !folder ||
    ticket.workCopy.folder !== folder ||
    tree !== ticket.workCopy.path ||
    (await realpath(folder)) !== folder ||
    (await realpath(tree)) !== tree
  )
    throw fail('Working folder changed. Reset the ticket copy before integration.', 409);
  const changes = await workspaceChanges(ids);
  return materialize(project, ticket, changes, tree, destination);
}

async function materialize(project, ticket, changes, tree, destination) {
  return compose(project, [{ ticket, changes, tree }], destination);
}

/**
 * @param {{ sequential?: boolean, roots?: string[], signal?: AbortSignal, repair?: Function, dependencies?: object, onResolution?: (report: {files:{path:string,semantic?:object,sha256?:string}[]}) => void }} options
 */
export async function compose(project, inputs, destination = '', options = {}) {
  const { roots = [], signal, onResolution } = options;
  const folder = project.path;
  const files = await scanFolder(folder);
  const source = new Map();
  const startingFiles = inputs.length > 1 ? hash(JSON.stringify(files)) : undefined;
  let overrides = new Map();
  if (inputs.length > 1 && !options.sequential) {
    const plan = await resolveChanges(project, inputs, files, roots, signal, options.repair, options.dependencies);
    onResolution?.(plan.report);
    if (plan.report.blocked) {
      const first = plan.report.files.find(f => f.outcome === 'conflict');
      throw fail(
        first ? 'Integration overlap in ' + first.path + ' · ' + first.reason : 'Too many changes to resolve safely.',
        409
      );
    }
    overrides = plan.overrides;
  }
  for (const { changes, tree } of inputs)
    for (const item of changes) {
      if (isSensitivePath(item.path)) throw fail('Integration excludes sensitive paths.', 409);
      const before = Object.hasOwn(files, item.path) ? files[item.path]?.sha256 : undefined;
      // A reviewed dependent may start at its prerequisite's exact output.
      // Check every preimage, including executable bits and deletions.
      if (
        options.sequential &&
        (before !== item.before || (before !== undefined && files[item.path].mode !== item.baseMode))
      )
        throw fail(
          'Candidate differs from the reviewed starting files in ' + item.path + '. Recheck these copies.',
          409
        );
      if (inputs.length <= 1 && before !== item.before && before !== item.after)
        throw fail('Integration conflict in ' + item.path + '. Review the project changes first.', 409);
      if (item.change === 'deleted') delete files[item.path];
      else {
        const merged = overrides.get(item.path);
        source.set(item.path, tree);
        files[item.path] = {
          sha256: merged ? hash(merged) : item.after,
          mode: item.mode,
          size: merged ? merged.length : (await stat(await confined(tree, item.path))).size
        };
      }
    }
  const manifest = Object.keys(files)
    .filter(path => !isSensitivePath(path))
    .sort()
    .map(path => ({ path, file: files[path] }));
  if (destination) {
    for (const { path, file } of manifest) {
      const bytes = overrides.get(path) ?? (await readFile(await confined(source.get(path) ?? folder, path)));
      if (hash(bytes) !== file.sha256) throw fail('Files changed while preparing integration.', 409);
      const to = join(destination, path);
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, bytes, { flag: 'wx', mode: file.mode });
    }
  }
  return hash(
    JSON.stringify([
      project.id,
      folder,
      project.testProfile,
      manifest,
      ...(startingFiles ? [startingFiles] : []),
      inputs.map(({ ticket, changes }) => [ticket?.id, ticket?.revision, changes])
    ])
  );
}

export async function checkIntegration(app, project, ticket, signal = undefined, independent = false) {
  if (!ticket && !canCheckDelivery(project))
    throw fail('Use an enabled, project-wide integration profile with a project folder.', 409);
  if (ticket && (ticket.status !== 'review' || !eligible(project, ticket)))
    throw fail('Integration needs a separate ticket in Review with matching automated checks.', 409);
  if (ticket) assertUnblocked(ticket, app.store.all('tickets'));
  const prepare = destination =>
    ticket ? candidate(project, ticket, app.dataDir, destination) : materialize(project, null, [], '', destination);
  if (project.testProfile.browser?.url)
    throw fail('A running URL cannot check an isolated copy. Configure a static web root for integration.', 409);
  if ((await app.projectPath(project.path)) !== project.path) throw fail('Review project folder access.', 409);
  const temp = await mkdtemp(join(tmpdir(), 'peyton-integration-'));
  const root = join(temp, 'candidate');
  const save = (passed, message, fingerprint = '') =>
    app.store.put('local_settings', {
      id: ticket ? 'integration:' + ticket.id : 'delivery:' + project.id,
      projectUpdatedAt: project.updatedAt,
      projectId: project.id,
      ticketId: ticket?.id,
      revision: ticket?.revision,
      at: now(),
      passed,
      message,
      fingerprint
    });
  try {
    await mkdir(root);
    const fingerprint = await prepare(root);
    const source = independent ? undefined : await app.sourceControl?.candidate(project, root);
    const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000);
    const { report } = await runVerification({
      ...app.verificationOptions,
      project: { ...project, path: root, signing: null },
      workspace: app.dataDir,
      outputDirectory: join(temp, 'results'),
      onEvent: () => {},
      signal: deadline
    });
    if (!independent && report.passed && app.autopilot?.status(project.id)?.buildInbox) {
      const { checkBuildInbox } = await import('./build-inbox.mjs');
      await checkBuildInbox(app, root, project, ticket ? [ticket] : [], report, deadline);
    }
    const failed = report.checks.find(c => !c.passed);
    if ((await prepare('')) !== fingerprint) throw fail('Integration inputs changed. Run checks again.', 409);
    if (!report.passed || !report.checks.length)
      throw Object.assign(
        fail(
          'Integration failed · ' +
            (failed?.name ?? 'checks incomplete') +
            '. Review the combined build before accepting.',
          409
        ),
        { repairable: localCheckFailure(report), fingerprint }
      );
    const members = ticket ? [ticket] : [];
    if (independent || qualityRequired(app.store, project, members)) {
      const receipt = await inspectQuality(
        app,
        project,
        root,
        temp,
        fingerprint,
        report,
        deadline,
        members,
        !ticket,
        independent
      );
      if (deadline.aborted || (await prepare('')) !== fingerprint)
        throw fail('Inputs changed during independent QA.', 409);
      saveQuality(app, project, receipt, members);
      if (independent) return receipt;
      if (!ticket && (receipt.gaps.length || receipt.rows.some(r => r.status === 'failed')))
        throw fail(
          'Project checks passed but independent QA has outstanding failures or regressions. Review the QA report.',
          409
        );
    }
    if (!signal?.aborted && !app.closing)
      await app.sourceControl?.integration(project, ticket ? [ticket] : [], source, true);
    signal?.throwIfAborted();
    return save(
      true,
      (ticket ? 'Passed on the combined source · ' : 'Project checks passed · ') +
        report.checks.map(c => c.name).join(', '),
      fingerprint
    );
  } catch (error) {
    signal?.throwIfAborted();
    const reason = error.status ? error.message : 'Could not prepare or check the combined source.';
    if (independent) throw fail(reason, 409);
    save(false, reason, error.fingerprint ?? '');
    await app.sourceControl?.integration(project, ticket ? [ticket] : [], null, false);
    throw Object.assign(fail(reason, 409), { repairable: error.repairable === true });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export const canCheckDelivery = project =>
  Boolean(
    project.integration === true &&
    project.path &&
    project.testProfile?.enabled &&
    project.testProfile.checkAfterBuild !== false &&
    !project.testProfile.ticketIds?.length &&
    !project.testProfile.browser?.url
  );

export async function checkDelivery(app, project) {
  if (app.hasActive() || app.queue.preferences().paused)
    throw fail('Wait for idle, unpaused dispatch before checking delivery.', 409);
  return app.maintain(() => checkIntegration(app, project, null), { resetConnector: false });
}

// The owner queues preflights. Execution is serial, never applies files or accepts tickets.
export async function checkProject(app, project, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 || new Set(ids).size !== ids.length)
    throw fail('Choose 1–20 different tickets.');
  if (project.integration !== true) throw fail('Enable integration checks in Project context first.', 409);
  const tickets = ids.map(id => app.store.get('tickets', id));
  if (tickets.some(t => t.projectId !== project.id || !eligible(project, t) || t.status !== 'review'))
    throw fail('Review the selected project tickets.', 409);
  if (app.hasActive() || app.queue.preferences().paused)
    throw fail('Wait for idle, unpaused dispatch before integration.', 409);
  return app.maintain(
    async () => {
      const results = [];
      for (const ticket of tickets) {
        if (app.closing) break;
        try {
          results.push(await checkIntegration(app, project, ticket));
        } catch (error) {
          results.push({ ticketId: ticket.id, passed: false, message: error.message });
        }
      }
      const group = compatibleReviews(project, tickets, app.store.all('tickets'));
      if (group.length > 1 && !app.closing) results.push(await checkGroup(app, project, group));
      return results;
    },
    { resetConnector: false }
  );
}

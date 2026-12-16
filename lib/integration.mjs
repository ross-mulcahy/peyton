import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scanFolder, workspaceChanges, workspacePaths } from './ticket-workspace.mjs';
import { hasWorkspace } from './ticket-folder.mjs';
import { confined, runVerification } from './verification.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { fail, now } from './store.mjs';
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
  const files = await scanFolder(folder);
  const source = new Map();
  for (const item of changes) {
    if (isSensitivePath(item.path)) throw fail('Integration excludes sensitive paths.', 409);
    const before = Object.hasOwn(files, item.path) ? files[item.path]?.sha256 : undefined;
    if (before !== item.before && before !== item.after)
      throw fail('Integration conflict in ' + item.path + '. Review the project changes first.', 409);
    if (item.change === 'deleted') delete files[item.path];
    else {
      source.set(item.path, tree);
      files[item.path] = {
        sha256: item.after,
        mode: item.mode,
        size: (await stat(await confined(tree, item.path))).size
      };
    }
  }
  const manifest = Object.keys(files)
    .filter(path => !isSensitivePath(path))
    .sort()
    .map(path => ({ path, file: files[path] }));
  if (destination) {
    for (const { path, file } of manifest) {
      const from = await confined(source.get(path) ?? folder, path);
      const bytes = await readFile(from);
      if (hash(bytes) !== file.sha256) throw fail('Files changed while preparing integration.', 409);
      const to = join(destination, path);
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, bytes, { flag: 'wx', mode: file.mode });
    }
  }
  return hash(JSON.stringify([project.id, folder, ticket.id, ticket.revision, project.testProfile, manifest, changes]));
}

export async function checkIntegration(app, project, ticket) {
  if (ticket.status !== 'review' || !eligible(project, ticket))
    throw fail('Integration needs a separate ticket in Review with matching automated checks.', 409);
  assertUnblocked(ticket, app.store.all('tickets'));
  if (project.testProfile.browser?.url)
    throw fail('A running URL cannot check an isolated copy. Configure a static web root for integration.', 409);
  if ((await app.projectPath(project.path)) !== project.path) throw fail('Review project folder access.', 409);
  const temp = await mkdtemp(join(tmpdir(), 'peyton-integration-'));
  const root = join(temp, 'candidate');
  const save = (passed, message, fingerprint = '') =>
    app.store.put('local_settings', {
      id: 'integration:' + ticket.id,
      projectId: project.id,
      ticketId: ticket.id,
      revision: ticket.revision,
      at: now(),
      passed,
      message,
      fingerprint
    });
  try {
    await mkdir(root);
    const fingerprint = await candidate(project, ticket, app.dataDir, root);
    const { report } = await runVerification({
      ...app.verificationOptions,
      project: { ...project, path: root, signing: null },
      workspace: app.dataDir,
      outputDirectory: join(temp, 'results'),
      onEvent: () => {},
      signal: AbortSignal.timeout(300000)
    });
    const failed = report.checks.find(c => !c.passed);
    if (!report.passed || !report.checks.length)
      throw fail(
        'Integration failed · ' +
          (failed?.name ?? 'checks incomplete') +
          '. Review the combined build before accepting.',
        409
      );
    if ((await candidate(project, ticket, app.dataDir)) !== fingerprint)
      throw fail('Integration inputs changed. Run checks again.', 409);
    return save(true, 'Passed on the combined source · ' + report.checks.map(c => c.name).join(', '), fingerprint);
  } catch (error) {
    const reason = error.status ? error.message : 'Could not prepare or check the combined source.';
    save(false, reason);
    throw fail(reason, 409);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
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
      return results;
    },
    { resetConnector: false }
  );
}

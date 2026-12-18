import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { fail, now } from './store.mjs';
import { verifiedForDependents } from './autonomy.mjs';
import {
  scanFolder,
  applyWorkspace,
  createWorkspace,
  discardWorkspace,
  workspacePaths,
  revertWorkspace
} from './ticket-workspace.mjs';
import { repository, collectSource, program } from './source-repository.mjs';
import { connectPrivate, pushPrivate, repositoryName } from './private-github.mjs';

const writable = p =>
  p?.path && !p.deletedAt && p.folderAccess?.mode === 'read-write' && p.folderAccess.path === p.path;
const label = t => 'PT-' + t.id.slice(0, 5).toUpperCase();
const branch = t => 'peyton/PT-' + t.id;
const errorText = e =>
  e.status === 409 ? e.message : 'Source operation failed. Check Git, folder permissions and available disk space.';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pathOf = (dataDir, p) => join(dataDir, 'source-control', p.id, 'settings.json');
async function load(dataDir, p) {
  try {
    return JSON.parse(await readFile(pathOf(dataDir, p), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
async function save(dataDir, p, state) {
  const path = pathOf(dataDir, p),
    tmp = path + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
  await rename(tmp, path);
}
async function validateFolder(app, p, state) {
  if (!writable(p) || (await app.projectPath(p.path)) !== p.path || (await realpath(p.path)) !== p.path)
    throw fail('Grant read and write access to this project folder first.', 409);
  const info = await stat(p.path);
  const identity = [p.id, p.workspace, p.path, info.dev, info.ino];
  if (state && !same(state.identity, identity)) throw fail('Project folder or workspace changed. Sync stopped.', 409);
  return identity;
}

async function linkStable(repo, from, to) {
  // The checked tree is already a commit. Publish both refs together or neither.
  const text = [
    'start',
    'update refs/heads/development ' + to + ' ' + from.development,
    'update refs/heads/main ' + to + ' ' + from.main,
    'prepare',
    'commit',
    ''
  ].join('\n');
  await new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'update-ref', '--stdin'], {
      cwd: repo.root,
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: ['pipe', 'ignore', 'ignore']
    });
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.once('exit', code =>
      code === 0 ? resolve(undefined) : reject(fail('Stable history changed. Check again.', 409))
    );
    child.stdin.end(text);
  });
}

export async function materialize(repo, sha, dir) {
  const entries = await repo.git('ls-tree', '-r', '--full-tree', sha);
  if (!entries || entries.split('\n').some(line => !/^100(?:644|755) blob /.test(line)))
    throw fail('Stable source contains an unsafe entry.', 409);
  const index = join(repo.root, 'restore-' + randomUUID());
  try {
    const git = (...args) =>
      program('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], repo.root, { GIT_INDEX_FILE: index });
    await git('read-tree', sha);
    await git('checkout-index', '--all', '--prefix=' + dir + '/');
  } finally {
    await rm(index, { force: true });
  }
}

async function restore(app, p, repo, state, body) {
  const heads = await repo.refs();
  if (
    !body.sha ||
    body.expected !== heads.workspace ||
    body.expectedMain !== heads.main ||
    !(await repo.history()).some(item => item.sha === body.sha)
  )
    throw fail('History changed. Reopen Source control.', 409);
  if (app.store.all('queue').some(j => j.projectId === p.id && ['running', 'queued'].includes(j.status)))
    throw fail('Pause queued work first.', 409);
  const before = await collectSource(p.path, app.dataDir);
  if (before.hash !== state.hashes.workspace) throw fail('New local edits detected. Save a checkpoint first.', 409);
  const dir = await mkdtemp(join(repo.root, 'restore-'));
  const opts = { dataDir: app.dataDir, projectId: p.id, ticketId: randomUUID(), folder: p.path };
  let copy;
  try {
    await materialize(repo, body.sha, dir);
    const desired = await collectSource(dir, app.dataDir);
    if ((await repo.tree(desired)) !== (await repo.git('rev-parse', body.sha + '^{tree}')))
      throw fail('Source exclusions have changed. Restore held.', 409);
    copy = await createWorkspace(opts);
    if ((await collectSource(copy.path, app.dataDir)).hash !== before.hash)
      throw fail('New local changes. Restore held.', 409);
    for (const name of before.files.keys()) if (!desired.files.has(name)) await rm(join(copy.path, name));
    for (const [name, file] of desired.files) {
      const full = join(copy.path, name);
      let parent = copy.path;
      for (const part of name.split('/').slice(0, -1)) {
        parent = join(parent, part);
        await mkdir(parent, { recursive: true });
        if ((await realpath(parent)) !== parent) throw fail('Link in restore path.', 409);
      }
      if (before.files.has(name)) await rm(full);
      await writeFile(full, file.bytes, { flag: 'wx', mode: file.mode });
    }
    const ids = { ...opts, target: p.path };
    const result = await applyWorkspace(ids);
    if (result.status !== 'applied') throw fail('Restore conflict. No files replaced.', 409);
    try {
      const head = await repo.commit('workspace', desired, 'Restore ' + body.sha.slice(0, 12));
      state.hashes.workspace = desired.hash;
      state.lastRestore = { at: now(), from: body.sha, to: head };
    } catch (error) {
      if (result.changes.length) await revertWorkspace(ids);
      throw error;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    if (copy) await discardWorkspace({ ...opts, all: true });
  }
}

// Keep the old folder intact, including private test output. Only tracked files
// from the approved Git tree enter the new copy. Its diff starts at the
// reviewed parent so accepting this ticket cannot apply the parent's changes.
async function adoptReviewed(ctx, ticket, plan, options, tip, reviewed, ref, saveState) {
  const { repo, p, state } = ctx,
    { guard, commit } = options.adopt;
  const { tree, manifest, root } = workspacePaths(options.dataDir, p.id, ticket.id, p.path);
  const held = () => fail('The checked source or original ticket copy changed. Recheck the evidence.', 409);
  if ((await realpath(root)) !== root || (await realpath(manifest)) !== manifest) throw held();
  const original = JSON.parse(await readFile(manifest, 'utf8'));
  if (
    original.ticketId !== ticket.id ||
    original.projectId !== p.id ||
    original.createdAt !== ticket.workCopy.createdAt ||
    original.version !== ticket.workCopy.version ||
    (await repo.git('merge-base', plan.sha, tip)) !== plan.sha ||
    (await repo.git('merge-base', reviewed, tip)) !== reviewed
  )
    throw held();
  const backup = await mkdtemp(tree + '.prior-');
  const next = join(backup, 'candidate'),
    old = join(backup, 'original'),
    parent = join(backup, 'parent');
  const previous = join(backup, 'base.json'),
    draft = join(root, 'new-' + randomUUID() + '.json');
  const full = 'refs/heads/' + ref;
  let moved = false,
    installed = false,
    advanced = false,
    replaced = false,
    settled = false;
  try {
    for (const [to, sha] of [
      [parent, reviewed],
      [next, tip]
    ]) {
      await mkdir(to, { mode: 0o700 });
      await materialize(repo, sha, to);
      const snap = await collectSource(to, options.dataDir);
      if (
        (to === next && snap.hash !== options.sourceHash) ||
        (await repo.tree(snap)) !== (await repo.git('rev-parse', sha + '^{tree}'))
      )
        throw held();
    }
    const files = await scanFolder(parent);
    const basedOn = plan.members.at(-1),
      createdAt = now();
    const baseline = { ...original, source: reviewed, createdAt, basedOn, method: 'git', files };
    await writeFile(previous, JSON.stringify(original), { mode: 0o600, flag: 'wx' });
    await writeFile(draft, JSON.stringify(baseline), { mode: 0o600, flag: 'wx' });
    await rm(parent, { recursive: true });
    const workCopy = {
      ...ticket.workCopy,
      method: 'git',
      basedOn,
      reviewBase: basedOn,
      createdAt,
      files: Object.keys(files).length
    };
    const tested = await scanFolder(next);
    guard();
    await rename(tree, old);
    moved = true;
    if (
      (await collectSource(old, options.dataDir)).hash !== state.hashes[ref] ||
      !same(original, JSON.parse(await readFile(manifest, 'utf8')))
    )
      throw held();
    await rename(next, tree);
    installed = true;
    await rename(draft, manifest);
    replaced = true;
    await repo.git('update-ref', full, tip, plan.sha);
    advanced = true;
    await saveState({ ...state, hashes: { ...state.hashes, [ref]: options.sourceHash }, at: now() });
    if (
      (await collectSource(tree, options.dataDir)).hash !== options.sourceHash ||
      (await collectSource(p.path, options.dataDir)).hash !== state.hashes.workspace
    )
      throw held();
    guard();
    if (!same(tested, await scanFolder(tree)) || !same(baseline, JSON.parse(await readFile(manifest, 'utf8'))))
      throw held();
    guard();
    commit({
      workCopy,
      backup: old,
      manifest: baseline,
      files: tested,
      sourceCheckpoint: { sha: tip, branch: ref, changed: true }
    });
    settled = true;
  } finally {
    if (!settled) {
      if (advanced) {
        await repo.git('update-ref', full, plan.sha, tip);
        await saveState(state);
      }
      if (replaced) await rename(previous, manifest);
      if (installed) await rename(tree, next);
      if (moved) await rename(old, tree);
      await rm(draft, { force: true });
      // Never delete a directory that could contain a displaced user copy.
      if (!moved) await rm(backup, { recursive: true, force: true });
    }
  }
}

export function createSourceControl(app, { connect = connectPrivate, push = pushPrivate } = {}) {
  const { dataDir, store } = app;
  const serial = new Map();
  let timer,
    closed = false;
  const locked = (id, fn) => {
    const promise = (serial.get(id) || Promise.resolve()).catch(() => {}).then(fn);
    serial.set(id, promise);
    const release = () => {
      if (serial.get(id) === promise) serial.delete(id);
    };
    promise.then(release, release);
    return promise;
  };
  async function open(p) {
    const original = await load(dataDir, p);
    const identity = await validateFolder(app, p, original);
    const repo = await repository(dataDir, p.id);
    const state = original || { identity, hashes: {}, holds: {}, members: [] };
    const heads = await repo.refs();
    if (original && (!heads.main || !heads.workspace || !heads.development))
      throw fail('Missing history. Reconnect only after recovering the local repository.', 409);
    if (!original) {
      const snapshot = await collectSource(p.path, dataDir);
      const sha = await repo.commit('workspace', snapshot, 'Initial source checkpoint');
      for (const name of ['main', 'development'])
        if (!heads[name]) await repo.git('update-ref', 'refs/heads/' + name, sha, '0'.repeat(40));
      state.hashes.workspace = snapshot.hash;
      await save(dataDir, p, state);
    }
    return { p, repo, state };
  }
  async function capture(ctx, ticket, stage, runId = '') {
    const { p, repo, state } = ctx;
    const ref = ticket ? branch(ticket) : 'workspace';
    try {
      let folder = p.path;
      if (ticket) {
        if (
          !/^[a-z0-9-]+$/i.test(ticket.id) ||
          ticket.projectId !== p.id ||
          ticket.workspace !== p.workspace ||
          ticket.deletedAt
        )
          throw fail('Review the ticket folder.', 409);
        if (ticket.workCopy?.status === 'active') {
          folder = workspacePaths(dataDir, p.id, ticket.id, p.path).tree;
          if (ticket.workCopy.folder !== p.path || ticket.workCopy.path !== folder)
            throw fail('Ticket folder changed.', 409);
        }
      }
      const snap = await collectSource(folder, dataDir);
      const old = (await repo.refs())[ref];
      let sha = old;
      if (!old || state.hashes[ref] !== snap.hash) {
        const message = [
          ticket ? label(ticket) + ' r' + ticket.revision : 'Workspace',
          stage,
          runId ? 'run ' + runId : ''
        ]
          .filter(Boolean)
          .join(' · ');
        sha = await repo.commit(ref, snap, message);
        state.hashes[ref] = snap.hash;
        state.at = now();
      }
      delete state.holds[ref];
      return { sha, changed: old !== sha, branch: ref };
    } catch (e) {
      state.holds[ref] = errorText(e);
      return null;
    }
  }

  async function synchronize(ctx, confirm = false) {
    const { repo, p, state } = ctx;
    if (!state.remote || state.paused || closed) return;
    const heads = await repo.refs();
    if (!confirm && same(heads, state.published) && !state.error) return;
    state.syncAttemptAt = now();
    try {
      await validateFolder(app, store.get('projects', p.id), state);
      await push(repo, state.remote, heads);
      state.published = heads;
      state.syncedAt = now();
      delete state.error;
    } catch (e) {
      state.error =
        e.status === 409
          ? e.message
          : 'Push pending. Check connectivity, GitHub access or conflicting remote history. Peyton will retry without force.';
    }
  }
  async function result(ctx) {
    const { repo, state, p } = ctx;
    const heads = await repo.refs();
    return {
      name: repositoryName(p),
      remote: state.remote,
      paused: state.paused,
      syncedAt: state.syncedAt,
      syncAttemptAt: state.syncAttemptAt,
      pendingRefs: Object.keys(heads).filter(ref => state.remote && heads[ref] !== state.published?.[ref]),
      pending: !!state.remote && !same(heads, state.published),
      error: state.error,
      holds: state.holds,
      heads,
      history: await repo.history(),
      integration: state.integration,
      lastRestore: state.lastRestore
    };
  }
  async function allCopies(ctx) {
    await capture(ctx, null, 'Project checkpoint');
    for (const t of store
      .all('tickets')
      .filter(t => t.projectId === ctx.p.id && !t.deletedAt && t.status !== 'done' && t.workCopy?.status === 'active'))
      await capture(ctx, t, 'Ticket checkpoint');
  }
  function action(id, body) {
    return locked(id, async () => {
      const p = store.get('projects', id);
      if (body.action === 'status' && !(await load(dataDir, p)))
        return { name: repositoryName(p), history: [], heads: {}, holds: {} };
      const ctx = await open(p);
      const { state, repo } = ctx;
      if (body.action === 'status') return result(ctx);
      if (body.action === 'pause') state.paused = true;
      else if (body.action === 'restore') await restore(app, p, repo, state, body);
      else if (['sync', 'connect', 'resume'].includes(body.action)) {
        await allCopies(ctx);
        if (body.action === 'connect') {
          if (state.remote || body.name !== repositoryName(p) || body.path !== p.path || state.holds.workspace)
            throw fail('Confirm the project folder and new private repository first.', 409);
          state.remote = await connect(repo, p, body.owner);
          await save(dataDir, p, state);
        }
        if (body.action === 'resume') state.paused = false;
      } else throw fail('Unknown source action.');
      await save(dataDir, p, state);
      await synchronize(ctx);
      await save(dataDir, p, state);
      return result(ctx);
    });
  }

  // Local writes never wait on GitHub. Ref comparisons survive crashes and
  // reconnects. Failed edits are captured too, and never promote a stable ref.
  async function checkpoint(project, ticket, stage, runId = '') {
    if (!writable(project) || closed) return;
    return locked(project.id, async () => {
      const p = store.get('projects', project.id);
      if ((project.projectFolder || project.path) !== p.path) return;
      const ctx = await open(p);
      const receipt = await capture(ctx, ticket, stage, runId);
      if (ticket && ticket.workCopy?.status !== 'active') await capture(ctx, null, stage, runId);
      await save(dataDir, p, ctx.state);
      if (receipt?.changed) requestSync(ctx);
      return receipt;
    }).catch(() => null);
  }

  async function integration(p, tickets, snapshot, passed) {
    if (p.autonomy !== 'L4' || !p.integration || !writable(p) || closed) return;
    return locked(p.id, async () => {
      const ctx = await open(p),
        { repo, state } = ctx;
      const ids = tickets.map(t => t.id);
      const current = store.all('tickets').filter(t => t.projectId === p.id && !t.deletedAt);
      const required = state.members.filter(id => !current.some(t => t.id === id && t.status === 'done'));
      let reason = '';
      if (!passed) reason = 'Checks failed. Previous stable source retained.';
      else if (
        !snapshot ||
        !same(p, store.get('projects', p.id)) ||
        tickets.some(t => !verifiedForDependents(t) || !current.some(c => same(c, t)))
      )
        reason = 'Waiting for current source, verified tickets and independent review.';
      else if (required.some(id => !ids.includes(id)))
        reason = 'Waiting for a combined check including earlier unaccepted work.';
      else {
        const parents = [];
        for (const t of tickets) {
          const s = await capture(ctx, t, 'Integrated ticket');
          if (s) parents.push(s.sha);
        }
        if (parents.length !== tickets.length) reason = 'Ticket source held. Stable source retained.';
        else {
          const heads = await repo.refs(),
            tree = await repo.tree(snapshot);
          if (tree !== (await repo.git('rev-parse', heads.main + '^{tree}'))) {
            const message = 'Verified integration · ' + (tickets.map(label).join(', ') || 'project') + ' [skip ci]';
            const next = await repo.git(
              'commit-tree',
              tree,
              ...[...new Set([heads.main, ...parents])].flatMap(h => ['-p', h]),
              '-m',
              message
            );
            await linkStable(repo, heads, next);
          }
          state.members = ids;
        }
      }
      state.integration = {
        at: now(),
        passed: !reason,
        message: reason || 'Local checks passed. Updated development and main.'
      };
      await save(dataDir, p, state);
      if (!reason) requestSync(ctx);
    }).catch(() => null);
  }
  // Snapshot all active copies under the same per-project lock. Never
  // check out a ref over the working folder, or select a worker-supplied SHA.
  async function recoveredSource(project, dir) {
    if (
      !writable(project) ||
      project.autonomy !== 'L4' ||
      !project.integration ||
      !store.all('local_settings').some(s => s.id === 'project-recovery:' + project.id && s.passed && s.base?.main)
    )
      return;
    return locked(project.id, async () => {
      const { state, repo } = await open(project);
      const heads = await repo.refs();
      if (heads.workspace === heads.main) return;
      if (
        heads.main !== heads.development ||
        !state.members.length ||
        state.members.some(id => {
          const ticket = store.get('tickets', id);
          return ticket.projectId !== project.id || (ticket.status !== 'done' && !verifiedForDependents(ticket));
        }) ||
        (await repo.git('merge-base', heads.main, heads.workspace)) !== heads.workspace ||
        (await collectSource(project.path, dataDir)).hash !== state.hashes.workspace
      )
        throw fail('Project source changed. Reconcile the stable branch before creating another copy.', 409);
      await materialize(repo, heads.main, dir);
      if (
        (await repo.tree(await collectSource(dir, dataDir))) !== (await repo.git('rev-parse', heads.main + '^{tree}'))
      )
        throw fail('Stable source cannot be reproduced safely.', 409);
      return heads.main;
    });
  }
  async function recoveryBase(project, dir, signal) {
    return locked(project.id, async () => {
      const ctx = await open(project),
        { repo, state } = ctx;
      await allCopies(ctx);
      await save(dataDir, project, state);
      if (Object.keys(state.holds).length)
        throw fail('Resolve the held Git snapshots before recovering this project.', 409);
      signal.throwIfAborted();
      const heads = await repo.refs();
      if (heads.main !== heads.development) throw fail('Stable branches disagree. Review local history.', 409);
      const members = state.members.map(id => store.get('tickets', id)).filter(t => t.status !== 'done');
      if (members.some(t => t.projectId !== project.id || !verifiedForDependents(t)))
        throw fail('A stable integration has changed. Recheck its review first.', 409);
      if (
        heads.workspace !== heads.main &&
        (await repo.git('rev-parse', heads.workspace + '^{tree}')) !==
          (await repo.git('rev-parse', heads.main + '^{tree}'))
      ) {
        if (!members.length || (await repo.git('merge-base', heads.main, heads.workspace)) !== heads.workspace)
          throw fail('The workspace and stable source have diverged. Preserve both before integration.', 409);
      }
      await materialize(repo, heads.main, dir);
      const stable = await collectSource(dir, dataDir);
      if ((await repo.tree(stable)) !== (await repo.git('rev-parse', heads.main + '^{tree}')))
        throw fail('Stable source cannot be reproduced safely.', 409);
      const copies = [];
      for (const ticket of store
        .where('tickets', 'projectId', project.id)
        .filter(t => t.status !== 'done' && t.workCopy?.status === 'active')) {
        signal.throwIfAborted();
        const sha = heads[branch(ticket)];
        if (!sha) throw fail('A working copy has no source checkpoint.', 409);
        const files = (await repo.git('diff', '--name-only', heads.workspace, sha, '--')).split('\n').filter(Boolean);
        copies.push({
          ticketId: ticket.id,
          revision: ticket.revision,
          sha,
          files,
          source: state.hashes[branch(ticket)]
        });
      }
      signal.throwIfAborted();
      // Confirm the pinned private destination, including when a stale local
      // receipt says all heads were pushed. A divergence still stops the push.
      await synchronize(ctx, true);
      await save(dataDir, project, state);
      const sync = await result(ctx);
      return {
        main: heads.main,
        workspace: heads.workspace,
        workspaceSource: state.hashes.workspace,
        members: members.map(t => t.id),
        copies,
        source: stable.hash,
        paths: [...stable.files.keys()],
        sync: {
          connected: !!state.remote,
          paused: !!state.paused,
          pending: sync.pendingRefs,
          error: sync.error,
          at: state.syncedAt
        }
      };
    });
  }
  // Retry just the changed project, even during long missions. Do not
  // rescan a worker's live files while they may be mid-edit.
  const scheduled = new Map();
  function requestSync({ p, state }) {
    if (closed || !timer || !state.remote || state.paused || scheduled.has(p.id)) return;
    scheduled.set(
      p.id,
      setTimeout(() => {
        scheduled.delete(p.id);
        if (closed || app.maintenance) return;
        locked(p.id, async () => {
          const project = store.get('projects', p.id);
          const ctx = await open(project);
          await synchronize(ctx);
          await save(dataDir, project, ctx.state);
        }).catch(() => {}); // The idle pass also retries durable pending refs.
      }, 1500).unref()
    );
  }
  async function tick() {
    if (closed || app.maintenance || app.hasActive() || app.writesInFlight) return;
    for (const p of store.all('projects').filter(writable)) {
      if (closed || app.maintenance || app.hasActive()) return;
      if (serial.has(p.id)) continue;
      await locked(p.id, async () => {
        const prior = await load(dataDir, p);

        const ctx = await open(p);
        if (!app.hasActive() && !app.maintenance) await allCopies(ctx);
        await synchronize(ctx);
        if (!same(ctx.state, prior)) await save(dataDir, p, ctx.state);
      }).catch(error => {
        console.warn('Background source sync held:', errorText(error));
      });
    }
  }
  // Read only. Never capture new changes as evidence of a past review.
  async function assertReviewed(p, tickets) {
    return locked(p.id, async () => {
      if (!(await load(dataDir, p))) throw fail('Missing managed Git history. Recheck project source.', 409);
      const { repo, state } = await open(p);
      const heads = await repo.refs();
      const changed = () => fail('The project or a reviewed copy changed. Reverify before building a candidate.', 409);
      if (
        !same(p, store.get('projects', p.id)) ||
        heads.main !== heads.development ||
        (await collectSource(p.path, dataDir)).hash !== state.hashes.workspace
      )
        throw changed();
      for (const ticket of tickets) {
        const build = store.get('runs', ticket.verified.buildRunId);
        const ref = branch(ticket),
          checkpoint = build.sourceCheckpoint;
        if (
          !checkpoint?.sha ||
          checkpoint.branch !== ref ||
          heads[ref] !== checkpoint.sha ||
          state.holds[ref] ||
          build.projectId !== p.id ||
          build.revision !== ticket.revision ||
          build.ticketId !== ticket.id ||
          (ticket.recoveryGroup?.main && ticket.recoveryGroup.main !== heads.main) ||
          (await collectSource(ticket.workCopy.path, dataDir)).hash !== state.hashes[ref]
        )
          throw changed();
      }
    });
  }
  // The actual common ancestor must be the saved workspace. Never merge
  // from today's stable head or from a potentially older ticket manifest.
  async function reconciliation(p, ticket, plan, options) {
    return locked(p.id, async () => {
      const changed = () => fail('The Git base, review or working copy changed. Check the current copies.', 409);
      if (closed || !(await load(dataDir, p))) throw changed();
      const ctx = await open(p);
      const { repo, state } = ctx,
        heads = await repo.refs(),
        ref = branch(ticket);
      const leaf = store.get('tickets', plan.members.at(-1));
      const reviewed = store.get('runs', leaf.verified.buildRunId).sourceCheckpoint?.sha;
      const tree = workspacePaths(dataDir, p.id, ticket.id, p.path).tree;
      if (
        !same(p, store.get('projects', p.id)) ||
        !same(ticket, store.get('tickets', ticket.id)) ||
        ticket.workCopy.path !== tree ||
        (await realpath(tree)) !== tree ||
        heads.main !== heads.development ||
        heads[ref] !== plan.sha ||
        state.holds[ref] ||
        !reviewed ||
        heads[branch(leaf)] !== reviewed ||
        state.holds[branch(leaf)] ||
        (await collectSource(tree, dataDir)).hash !== state.hashes[ref] ||
        (await collectSource(p.path, dataDir)).hash !== state.hashes.workspace ||
        (await repo.git('merge-base', plan.sha, reviewed)) !== heads.workspace
      )
        throw changed();
      const pinned = { base: heads.workspace, stable: heads.main, reviewed };
      if (options.dir) {
        const dirs = ['base', 'reviewed', 'ticket'];
        for (const [i, sha] of [heads.workspace, reviewed, plan.sha].entries()) {
          const dest = join(options.dir, dirs[i]);
          await mkdir(dest);
          await materialize(repo, sha, dest);
          const source = await collectSource(dest, dataDir);
          if (
            (await repo.tree(source)) !== (await repo.git('rev-parse', sha + '^{tree}')) ||
            (i === 1 && source.hash !== options.reviewedHash)
          )
            throw changed();
        }
        return pinned;
      }
      if (!same(pinned, options.pinned)) throw changed();
      if (options.inherited) {
        const { source, runId, adopt } = options;
        if (
          !adopt ||
          !source?.hash ||
          !runId ||
          !verifiedForDependents(leaf) ||
          !same(leaf, options.inherited) ||
          state.hashes[branch(leaf)] !== options.reviewedHash ||
          (await collectSource(leaf.workCopy.path, dataDir)).hash !== options.reviewedHash
        )
          throw changed();
        // Keep the worker checkpoint as first parent so the independent
        // review still walks the complete series of implementation steps.
        const oid = await repo.tree(source);
        const tip = await repo.git(
          'commit-tree',
          oid,
          '-p',
          plan.sha,
          '-p',
          reviewed,
          '-m',
          label(ticket) + ' r' + ticket.revision + ' · Reviewed update · run ' + runId + ' [skip ci]'
        );
        await adoptReviewed(
          ctx,
          ticket,
          plan,
          { ...options, dataDir, sourceHash: source.hash },
          tip,
          reviewed,
          ref,
          next => save(dataDir, p, next)
        );
        return { sha: tip, branch: ref };
      }
      const baseRef = ref + '-reconciled';
      const correction = options.correction;
      if (
        correction &&
        (!/^[a-f0-9]{64}$/.test(correction.key) ||
          !/^[a-f0-9]{40}$/.test(correction.parent) ||
          heads[baseRef] !== correction.parent)
      )
        throw changed();
      const first = correction ? baseRef + '-fix-' + correction.key : baseRef;
      // Check failures and review findings can occur in either order. Pin
      // every ancestor, preserving each rejected candidate and private draft.
      let suffix = '',
        parent = correction?.parent;
      const extend = (sha, step) => {
        if (sha === undefined) return;
        if (!/^[a-f0-9]{40}$/.test(sha) || heads[first + suffix] !== sha) throw changed();
        parent = sha;
        suffix += step;
      };
      if (correction?.steps) {
        for (const step of correction.steps) {
          if (!step.sha || !['checks', 'review'].includes(step.kind)) throw changed();
          extend(step.sha, '-' + step.kind);
          // Keep long series below the filesystem component length limit.
          if (suffix.length > 70) suffix = '-from-' + step.sha;
        }
      } else {
        extend(correction?.beforeReview, '-checks');
        extend(correction?.reviewedFix, '-review');
        extend(correction?.failedCheck, '-checks');
      }
      const name = first + suffix;
      // Interrupted edits are local recovery data, never branches to sync or review.
      const draftRef = options.draft && correction ? 'refs/peyton-drafts/' + correction.key + suffix : null;
      const tip = draftRef ? await repo.git('for-each-ref', '--format=%(objectname)', draftRef) : heads[name];
      if (options.expected) {
        if (tip !== options.expected) throw changed();
        if (options.adopt) {
          if (draftRef || !options.sourceHash) throw changed();
          return adoptReviewed(ctx, ticket, plan, { ...options, dataDir }, tip, reviewed, ref, next =>
            save(dataDir, p, next)
          );
        }
        if (options.checkout) {
          await mkdir(options.checkout, { mode: 0o700 });
          await materialize(repo, tip, options.checkout);
          const source = await collectSource(options.checkout, dataDir);
          if (
            source.hash !== options.sourceHash ||
            (await repo.tree(source)) !== (await repo.git('rev-parse', tip + '^{tree}'))
          )
            throw changed();
        }
        return;
      }
      options.current();
      if (correction) {
        if (heads[name]) throw changed();
        if (draftRef) {
          if (tip !== (options.previous || '')) throw changed();
          const tree = await repo.tree(options.source);
          options.current();
          const sha = await repo.git('commit-tree', tree, '-p', tip || parent, '-m', 'Partial verification edit');
          await repo.git('update-ref', draftRef, sha, tip || '0'.repeat(40));
          return { sha, source: options.source.hash };
        }
        const sha = await repo.commit(name, options.source, label(ticket) + ' · Verification correction', [parent]);
        return { sha, branch: name };
      }
      const sha = await repo.commit(name, options.source, label(ticket) + ' · Reconciled working copy', [
        plan.sha,
        reviewed
      ]);
      requestSync(ctx);
      return { sha, branch: name };
    });
  }
  async function candidate(p, root) {
    if (writable(p) && p.autonomy === 'L4' && p.integration)
      return realpath(root)
        .then(path => collectSource(path, dataDir))
        .catch(() => null);
  }
  return {
    action,
    assertReviewed,
    reconciliation,
    recoveryBase,
    recoveredSource,
    checkpoint,
    integration,
    candidate,
    tick,
    start() {
      const next = () => {
        if (!closed) {
          timer = setTimeout(
            () =>
              tick()
                .catch(() => {})
                .finally(next),
            30000
          );
          timer.unref();
        }
      };
      next();
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      for (const pending of scheduled.values()) clearTimeout(pending);
      await Promise.allSettled([...serial.values()]);
    }
  };
}

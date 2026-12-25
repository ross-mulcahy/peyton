import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import {
  connectorFrame,
  connectorPolicy,
  connectorGrant,
  connectorAccess,
  connectorPermission,
  validConnectorPolicy,
  createAppConnectorManager,
  verifySavedAttachment
} from '../lib/app-connector.mjs';
import { legacyAttachmentSource, saveAsPermission, saveAsConnectorPolicy } from '../lib/app-connector.mjs';
import { attachmentGrant } from './fixtures/attachment-grant.mjs';
const exec = promisify(execFile);
const ticketId = '11111111-1111-4111-8111-111111111111';
const project = {
  id: 'p',
  path: '/project',
  signing: {
    status: 'approved',
    projectPath: '/project',
    bundle: 'build/Peyton Mail.app',
    identitySha1: 'A'.repeat(40)
  }
};

test('a pinned legacy scope stays non-executable until an explicit corrected-target grant exists', () => {
  const ticket = { id: ticketId },
    source = attachmentGrant(project, ticket);
  const scoped = { ...project, permissions: [source] };
  assert.equal(legacyAttachmentSource(scoped, ticket)?.id, source.id);
  assert.equal(connectorGrant(scoped, ticket), null);
  const grant = {
    ...source,
    id: randomUUID(),
    ...saveAsPermission(source),
    sourcePermissionId: source.id,
    appConnector: saveAsConnectorPolicy(project, ticket.id, source.id)
  };
  assert.ok(validConnectorPolicy(grant.appConnector));
  assert.equal(connectorGrant({ ...scoped, permissions: [source, grant] }, ticket)?.id, grant.id);
  for (const change of [
    { actions: ['send mail'] },
    { limits: source.limits + ' Read other messages too.' },
    { projectPath: '/outside' },
    { approvedBy: 'worker' }
  ])
    assert.equal(legacyAttachmentSource({ ...project, permissions: [{ ...source, ...change }] }, ticket), null);
  assert.equal(connectorGrant({ ...project, permissions: [grant] }, ticket), null, 'source authority cannot disappear');
  assert.equal(
    connectorGrant(
      { ...scoped, permissions: [source, { ...grant, limits: grant.limits + ' Broader access.' }] },
      ticket
    ),
    null
  );
  assert.equal(validConnectorPolicy({ ...grant.appConnector, destination: '../outside' }), false);
  assert.throws(() => connectorFrame(null));
});

test('identical saved permission needs no adapter approval; legacy restrictions remain technical blockers', () => {
  const grant = {
    id: 'existing',
    projectId: project.id,
    projectPath: project.path,
    status: 'approved',
    approvedBy: 'owner',
    sourceTicketId: ticketId,
    ...connectorPermission
  };
  const saved = structuredClone(grant),
    withGrant = { ...project, permissions: [grant] };
  assert.equal(connectorGrant(withGrant, { id: ticketId })?.id, grant.id);
  assert.deepEqual(grant, saved, 'deriving execution metadata must not rewrite owner authority');
  assert.deepEqual(connectorAccess(withGrant, { id: ticketId }), { state: 'approved', grantId: grant.id });
  for (const change of [
    { sourceTicketId: randomUUID() },
    { resource: 'all messages' },
    { limits: connectorPermission.limits + ' Only build 104.' },
    { actions: [connectorPermission.actions[0]] },
    { appConnector: null },
    { status: 'revoked' },
    { projectPath: '/elsewhere' },
    { approvedBy: 'worker' }
  ])
    assert.equal(connectorGrant({ ...project, permissions: [{ ...grant, ...change }] }, { id: ticketId }), null);
  const legacy = {
    ...grant,
    resource: 'Peyton Mail · one owner-selected [Peyton test] Gmail message',
    actions: ['Read attachment metadata for the one already-read message Ross selects.'],
    limits: 'Build 104 only.'
  };
  const legacyProject = { ...project, permissions: [legacy] };
  assert.equal(connectorGrant(legacyProject, { id: ticketId }), null);
  assert.equal(connectorAccess(legacyProject, { id: ticketId }).state, 'adapter-blocked');
  assert.equal(connectorAccess(legacyProject, { id: randomUUID() }), null);
  assert.equal(connectorAccess({ ...legacyProject, path: '/moved' }, { id: ticketId }), null);
});

test('VF-01a: app checks need an exact owner grant and cannot cross project, ticket, identity, folder or action', () => {
  const policy = connectorPolicy(project, ticketId);
  assert.ok(validConnectorPolicy(policy));
  const grant = {
    id: 'g',
    projectId: 'p',
    projectPath: '/project',
    status: 'approved',
    approvedBy: 'owner',
    ...connectorPermission,
    appConnector: policy
  };
  assert.equal(connectorGrant({ ...project, permissions: [grant] }, { id: ticketId })?.id, 'g');
  for (const change of [
    { projectId: 'other' },
    { projectPath: '/other' },
    { status: 'revoked' },
    { actions: ['send mail'] },
    { appConnector: { ...policy, operation: 'mail.send' } },
    { appConnector: { ...policy, maxBytes: 25000001 } },
    { appConnector: { ...policy, destination: '../outside' } }
  ])
    assert.equal(connectorGrant({ ...project, permissions: [{ ...grant, ...change }] }, { id: ticketId }), null);
  assert.equal(connectorGrant({ ...project, permissions: [grant] }, { id: randomUUID() }), null);
  assert.equal(
    connectorGrant(
      { ...project, signing: { ...project.signing, identitySha1: 'B'.repeat(40) }, permissions: [grant] },
      { id: ticketId }
    ),
    null
  );
  assert.throws(() =>
    connectorFrame({
      type: 'result',
      id: randomUUID(),
      code: 'passed',
      bytes: 3,
      sha256: 'f'.repeat(64),
      readPreserved: true,
      labelsPreserved: true,
      starsPreserved: true,
      body: 'private'
    })
  );
});

let executable;
async function fixture(t, mode = 'ready') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-app-connector-')));
  await mkdir(join(dir, 'build'));
  await writeFile(join(dir, 'mode.txt'), mode);
  if (!executable) {
    const output = resolve('.cache/app-connector/fixture');
    await mkdir(resolve('.cache/app-connector/module-cache'), { recursive: true });
    await exec(
      '/usr/bin/xcrun',
      [
        'swiftc',
        '-parse-as-library',
        '-module-cache-path',
        resolve('.cache/app-connector/module-cache'),
        'scripts/connectors/PeytonAppConnector.swift',
        'test/fixtures/app-connector.swift',
        '-o',
        output
      ],
      // A cold Swift module cache can take over a minute on the hosted macOS runner.
      { timeout: 180000 }
    );
    executable = output;
  }
  let permitted = true;
  const grant = { id: randomUUID(), projectId: 'p', appConnector: connectorPolicy(project, ticketId) };
  const authority = {
    grant,
    mode: 'fixture',
    snapshot: {
      executable,
      bundle: dir,
      root: dir,
      identity: { sha256: 'a'.repeat(64), version: '1.2.3', build: '7' },
      baseline: { id: 'baseline' }
    }
  };
  const manager = createAppConnectorManager({
    authorize: async () => {
      if (!permitted) throw Object.assign(Error('revoked'), { status: 403 });
      return authority;
    },
    verify: async () => {},
    operationTimeoutMs: 5000
  });
  t.after(async () => {
    manager.close();
    await rm(dir, { recursive: true, force: true });
  });
  const wait = async predicate => {
    for (let n = 0; n < 500; n++) {
      if (await predicate()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw Error('Connector did not reach expected state');
  };
  const prepare = async () => {
    const session = await manager.prepare(ticketId);
    await wait(() => session.state !== 'connecting');
    return session;
  };
  return {
    dir,
    manager,
    authority,
    prepare,
    wait,
    revoke: () => {
      permitted = false;
    }
  };
}
test(
  'VF-01a: real native private-pipe adapter writes one bounded file and independently verifies its hash',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await f.prepare();
    let sent = 0;
    const id = randomUUID();
    const result = await f.manager.execute(ticketId, id, {
      signal: new AbortController().signal,
      onSent: () => {
        sent++;
      }
    });
    assert.equal(result.passed, true);
    assert.equal(sent, 1);
    const data = await readFile(join(f.dir, result.relativeFile));
    assert.equal(data.toString(), 'synthetic attachment');
    assert.equal(result.sha256, createHash('sha256').update(data).digest('hex'));
    await assert.rejects(
      f.manager.execute(ticketId, randomUUID(), { signal: new AbortController().signal }),
      /not ready/
    );
    assert.equal((await readdir(join(f.dir, 'build/peyton-checks'))).length, 1);
  }
);
test(
  'VF-01a: sign-in readiness recovers automatically without relaunching or a second owner approval',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, 'needs-sign-in'),
      session = await f.prepare();
    assert.equal(session.state, 'needs-sign-in');
    const pid = session.child.pid;
    await writeFile(join(f.dir, 'mode.txt'), 'ready');
    await f.wait(() => session.state === 'ready');
    assert.equal((await f.manager.prepare(ticketId)).child.pid, pid);
    assert.equal(
      (await f.manager.execute(ticketId, randomUUID(), { signal: new AbortController().signal })).passed,
      true
    );
  }
);
test(
  'VF-01a: revocation, altered mailbox state, fixture/live mismatch and output links cannot pass',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await f.prepare();
    f.revoke();
    await assert.rejects(
      f.manager.execute(ticketId, randomUUID(), { signal: new AbortController().signal }),
      /revoked/
    );
    const changed = await fixture(t, 'changed');
    await changed.prepare();
    assert.equal(
      (await changed.manager.execute(ticketId, randomUUID(), { signal: new AbortController().signal })).passed,
      false
    );
    const mismatch = await fixture(t);
    mismatch.authority.mode = 'live';
    const session = await mismatch.prepare();
    assert.equal(session.state, 'unavailable');
    const link = await fixture(t);
    await rm(join(link.dir, 'build'), { recursive: true });
    const outside = join(link.dir, 'outside');
    await mkdir(outside);
    await symlink(outside, join(link.dir, 'build'));
    await link.prepare();
    await assert.rejects(
      link.manager.execute(ticketId, randomUUID(), { signal: new AbortController().signal }),
      /without links/
    );
    assert.deepEqual(await readdir(outside), []);
  }
);
test(
  'VF-01a: cancellation stops the owned app group; partial or tampered output never becomes a pass',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, 'delay'),
      session = await f.prepare(),
      controller = new AbortController(),
      id = randomUUID();
    const pending = f.manager.execute(ticketId, id, { signal: controller.signal });
    const caught = assert.rejects(pending, /closed|cancelled/);
    await f.wait(() => session.sent);
    controller.abort();
    await caught;
    assert.deepEqual(await readdir(join(f.dir, 'build/peyton-checks')), []);
    const path = join(f.dir, 'tampered');
    await writeFile(path, 'x');
    await assert.rejects(verifySavedAttachment(path, { bytes: 1, sha256: 'f'.repeat(64) }), /hash/);
  }
);

test(
  'VF-01a: failure to persist consumption stops the owned app without sending or an unhandled rejection',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await f.prepare();
    await assert.rejects(
      f.manager.execute(ticketId, randomUUID(), {
        signal: new AbortController().signal,
        onSent: () => {
          throw Error('Synthetic durable write failure');
        }
      }),
      /durable write failure/
    );
    assert.deepEqual(await readdir(join(f.dir, 'build/peyton-checks')), []);
  }
);

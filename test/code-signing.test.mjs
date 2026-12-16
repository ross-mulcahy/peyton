import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  parseIdentities,
  riskyEntitlements,
  activeSigning,
  listIdentities,
  listUnusableIdentities,
  selfSignedCodeSigning
} from '../lib/code-signing.mjs';
import { runVerification } from '../lib/verification.mjs';
import { suspendRestoredAuthority } from '../lib/backups.mjs';
import { createApp } from '../server.mjs';

const dev = 'A'.repeat(40),
  distribution = 'B'.repeat(40);
const identities = `  1) ${dev} "Apple Development: Test Owner (TEAM123456)"
  2) ${distribution} "Developer ID Application: Test Owner (TEAM123456)"
     2 valid identities found`;
// Public test certificates (no keys): one self-signed for code signing, one issued by a test CA.
const selfSha = '7E6496EE4202EF8200F5202CA22797CCE8924EFB',
  issuedSha = 'EF487666233EA29A53025C7EDB267F018049B063';
const selfPem = `-----BEGIN CERTIFICATE-----
MIIDPTCCAiWgAwIBAgIUc2WNox+h5R/tGSBC8S2Mspc4jRAwDQYJKoZIhvcNAQEL
BQAwHTEbMBkGA1UEAwwSTG9jYWwgVGVzdCBTaWduaW5nMB4XDTI2MTIxMDIxMzU0
OFoXDTM2MTIwNzIxMzU0OFowHTEbMBkGA1UEAwwSTG9jYWwgVGVzdCBTaWduaW5n
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApEXFCDcxIWHAPhrZ1eO4
dCi0iNi8zVEaw29U9JYHw8HOe5TN/766QXIMLQXhU4GZRQ9F0rjE1lsSIBtNXyf+
kfyRR2snhG8or7Zp7x5XRnMI0t6wuvQFyoYyrdkN20ENRRqySXsrlf3nr26c3tFV
O17JvLh+lGad3uSWxHlM8emH9/bJkMxZhCXWQoFbM3KrrbfQfg1vMMpT/XlkE6fc
5wiQw79su8L7I8F3vitHnadU0L2dr94yMXsWWf1BwmdJV6kXvKI0yf3pcfxJ2879
hCjOp5jWCVLHgqS/XYCQv1/8onrRQEvQJvd5TU5WSWshg+1nE3zEtpGh+djoyVeD
1wIDAQABo3UwczAdBgNVHQ4EFgQU1QV94bg+otp/zRjqdA25XfDbfbswHwYDVR0j
BBgwFoAU1QV94bg+otp/zRjqdA25XfDbfbswDwYDVR0TAQH/BAUwAwEB/zATBgNV
HSUEDDAKBggrBgEFBQcDAzALBgNVHQ8EBAMCB4AwDQYJKoZIhvcNAQELBQADggEB
AF0fkPSLGKeQJ8W2XEAo2L2XJ7CBYqB3wiQtlNiYieOZXIlqmswTgPK4u16HBBb+
eiPK4Oiaynwn/igDVsc4de7H18zgYBDYezO5YtDSqK+eqAO+7DYeYq2OEvaUnTp6
G2ySjcjdw4eNBb5MJk/e3Rjy7QKp/BkITwjZSpS4m/81ikWF2HRB7mdMeALeIGnm
6ywuNlMA0slPkbNhCFqKAMAi4WaLgujdl7V6KNo2CDoWICdZxPdSWaDGGV/r3C/4
3YoILjoQvze6XhVA8rZsu6coaL58XfJ5gwOLFyqDZ67iDBjkjrxB4IdulCnD5aqz
SrOIPh+S27F9s7bv6m3qEz8=
-----END CERTIFICATE-----`;
const issuedPem = `-----BEGIN CERTIFICATE-----
MIIDEDCCAfigAwIBAgIUDwR+SQgMxRMO0CYlzIPfuckvtmwwDQYJKoZIhvcNAQEL
BQAwEjEQMA4GA1UEAwwHVGVzdCBDQTAeFw0yNjEyMTAyMTM1NDhaFw0zNjEyMDcy
MTM1NDhaMBkxFzAVBgNVBAMMDklzc3VlZCBTaWduaW5nMIIBIjANBgkqhkiG9w0B
AQEFAAOCAQ8AMIIBCgKCAQEAz31ZeAXdBxPyXvFj6Iny3ARzZJuUqKzYnM01yt/4
5MJVr/ECkRTde/0ni3MmHkBXS0qV5V38A7+QHZmmRxPJOjfJk0Xr+ehWFxwqeBZp
doin/aYMV/b8ZwOOh0i55MaOla4uyAOBe7CPosgZ9j9/KQ581DrDChO3eOP/GehG
KqXpJrV0IROeZ3OnoBzq08h3Z7GdoKKDmCdIXYlQKXMf++X2rslMo1YDpDVPZRyX
3KiDW/cAuP8DBOu6LWmdcRQRBbbuMjC+NJ0F7Dv6vky+/aQ6jMF6xsp+UUZOZq1A
jhKMDT+dMpJKrOhNCf8KEv0nlmDa5bLh/88zkYgd54z7SQIDAQABo1cwVTATBgNV
HSUEDDAKBggrBgEFBQcDAzAdBgNVHQ4EFgQUQR32BTTJEnzT4/ADv7rFJ46vEcEw
HwYDVR0jBBgwFoAUTM53L5OkZCoBo3V/e5KVEqX+5HQwDQYJKoZIhvcNAQELBQAD
ggEBAD4xUF1+DjLPWKYDQj8y5ThGWK9RzA9c2xNR9K1Wfp/pQKd6Cz5Kqu3JM0Yb
YRtHY8LKzHQ+FN1qWdwzl4BPDlt16wmI2/4X4lFixtGIqFTG8LOD4+4vQXcpU4Sf
hdh0Z8XC5pyPSXv9V2jp34h4q98rQsOHqS+kQ2sPOJdCXj2QDKVD3LAF4egOmFuf
recrSBS/Wr2Nci24nQVi6kAzK9FMNDB7c4XfTUi3vBlh2OEtDxROir0RA/AUaBlL
7lt/PYr1k2vshGxdqeH502P7g8SNoWA7WuGMe5YlZYal2iJ3z4YxG73soJDYYIOh
/GSGMcTN4MqEpBTkKJbsLobwO1o=
-----END CERTIFICATE-----`;
const allIdentities = `Policy: Code Signing
  Matching identities
  1) ${dev} "Apple Development: Test Owner (TEAM123456)"
  2) ${distribution} "Developer ID Application: Test Owner (TEAM123456)"
  3) ${selfSha} "Local Test Signing" (CSSMERR_TP_NOT_TRUSTED)
  4) ${issuedSha} "Issued Signing" (CSSMERR_TP_NOT_TRUSTED)
     4 identities found

  Valid identities only
${identities}`;

// A stand-in for /usr/bin/security and /usr/bin/codesign that records calls.
function fakeTools(calls = []) {
  return async (file, args) => {
    calls.push([file, ...args]);
    if (file === '/usr/bin/security' && args[0] === 'find-certificate')
      return { code: 0, output: { 'Local Test Signing': selfPem, 'Issued Signing': issuedPem }[args[3]] ?? '' };
    if (file === '/usr/bin/security') return { code: 0, output: args.includes('-v') ? identities : allIdentities };
    if (args[0] === '--force') {
      await writeFile(join(args.at(-1), 'Contents', 'signed-by-test'), args[2]);
      return { code: 0, output: '' };
    }
    if (args[0] === '--verify') return { code: 0, output: 'valid on disk' };
    return { code: 0, output: 'CDHash=abc123\nAuthority=Apple Development: Test Owner (TEAM123456)\n' };
  };
}
async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-sign-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'build', 'Demo.app', 'Contents', 'MacOS'), { recursive: true });
  await writeFile(join(root, 'build', 'Demo.app', 'Contents', 'MacOS', 'demo'), 'binary');
  await writeFile(join(root, 'build', 'Demo.app', 'Contents', 'Info.plist'), '<plist/>');
  await writeFile(
    join(root, 'app.entitlements'),
    '<plist><dict><key>com.apple.security.app-sandbox</key><true/></dict></plist>'
  );
  await writeFile(join(root, 'source.txt'), 'x');
  return root;
}
const signing = root => ({
  identitySha1: dev,
  identityName: 'Apple Development: Test Owner (TEAM123456)',
  bundle: 'build/Demo.app',
  entitlements: '',
  entitlementsSha256: '',
  projectPath: root,
  status: 'approved'
});

test('Apple Development and local self-signed identities are offered; risky entitlements are flagged', async () => {
  assert.deepEqual(
    (await listIdentities({ exec: fakeTools() })).map(item => [item.name, item.kind]),
    [
      ['Apple Development: Test Owner (TEAM123456)', 'apple-development'],
      ['Local Test Signing', 'self-signed']
    ]
  );
  assert.equal(parseIdentities(allIdentities).find(item => item.sha1 === selfSha).status, 'CSSMERR_TP_NOT_TRUSTED');
  assert.equal(selfSignedCodeSigning(selfPem, selfSha), true);
  assert.equal(selfSignedCodeSigning(issuedPem, issuedSha), false, 'issued by another certificate');
  assert.equal(selfSignedCodeSigning(selfPem, issuedSha), false, 'fingerprint must match the identity');
  assert.deepEqual(
    riskyEntitlements('<key>com.apple.security.get-task-allow</key><true/><key>com.apple.security.app-sandbox</key>'),
    ['com.apple.security.get-task-allow']
  );
  assert.equal(activeSigning({ path: '/a', signing: { status: 'approved', projectPath: '/b' } }), null);
});

test('after checks pass Peyton signs a copy outside the project and smoke-tests the signed copy', async t => {
  const root = await project(t);
  const keep = join(root + '-data', 'signed', 'p1');
  t.after(() => rm(root + '-data', { recursive: true, force: true }));
  const calls = [],
    commands = [];
  const result = await runVerification({
    project: {
      path: root,
      signing: signing(root),
      testProfile: {
        version: 1,
        sources: ['source.txt'],
        commands: [{ name: 'Build', kind: 'build', argv: ['/usr/bin/true'] }],
        native: { executable: 'build/Demo.app/Contents/MacOS/demo' }
      }
    },
    outputDirectory: join(root + '-data', 'run'),
    signedDirectory: keep,
    signal: new AbortController().signal,
    onEvent: () => {},
    signingExec: fakeTools(calls),
    commandImpl: async (argv, { output, native }) => {
      commands.push(argv[0]);
      if (native)
        await writeFile(
          join(output, 'report.json'),
          JSON.stringify({ format: 'peyton-native-smoke', passed: true, checks: [{ name: 'opens', passed: true }] })
        );
      return { passed: true, exitCode: 0, log: 'ok', error: '' };
    }
  });
  assert.equal(result.report.passed, true, JSON.stringify(result.report.checks));
  const check = result.report.checks.find(c => c.kind === 'code-signing');
  assert.equal(check.cdhash, 'abc123');
  assert.equal(check.signedPath, join(keep, 'Demo.app'));
  // The project's own bundle is untouched; the kept copy is signed.
  await assert.rejects(access(join(root, 'build', 'Demo.app', 'Contents', 'signed-by-test')));
  assert.equal(await readFile(join(keep, 'Demo.app', 'Contents', 'signed-by-test'), 'utf8'), dev);
  const sign = calls.find(call => call[1] === '--force');
  assert.deepEqual(sign.slice(0, 7), [
    '/usr/bin/codesign',
    '--force',
    '--sign',
    dev,
    '--options',
    'runtime',
    '--timestamp=none'
  ]);
  assert.ok(!sign.at(-1).startsWith(root + '/'), 'signing happens outside the project folder');
  // The native smoke ran the signed copy inside the sandboxed test output.
  assert.match(commands[1], /\.peyton-test-output\/.+\/signed\/Demo\.app\/Contents\/MacOS\/demo$/);
});

test('signing refuses a bundle symlink that leaves it and a changed entitlements file', async t => {
  const root = await project(t);
  t.after(() => rm(root + '-data', { recursive: true, force: true }));
  await symlink('/etc/hosts', join(root, 'build', 'Demo.app', 'Contents', 'escape'));
  const run = settings =>
    runVerification({
      project: {
        path: root,
        signing: settings,
        testProfile: { version: 1, commands: [{ name: 'Build', kind: 'build', argv: ['/usr/bin/true'] }] }
      },
      outputDirectory: join(root + '-data', 'run'),
      signedDirectory: join(root + '-data', 'signed'),
      signal: new AbortController().signal,
      onEvent: () => {},
      signingExec: fakeTools(),
      commandImpl: async () => ({ passed: true, exitCode: 0, log: 'ok', error: '' })
    });
  let { report } = await run(signing(root));
  assert.equal(report.passed, false);
  assert.match(JSON.stringify(report.checks), /symlink that leaves it/);
  ({ report } = await run({ ...signing(root), entitlements: 'app.entitlements', entitlementsSha256: 'stale' }));
  assert.equal(report.passed, false);
  assert.match(report.checks.find(c => c.kind === 'code-signing').error, /entitlements file changed/);
});

test('the owner previews and approves signing per project; restore turns it off', async t => {
  const root = await project(t);
  const app = createApp({
    dataDir: root + '-data',
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    verificationOptions: { signingExec: fakeTools() }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root + '-data', { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const call = async (path, body, status = 200) => {
    const r = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };
  const created = await call('/api/projects', { name: 'Signed app', workspace: 'personal', path: root });
  assert.deepEqual(
    (await call('/api/signing/identities')).identities.map(i => i.sha1),
    [dev, selfSha]
  );
  await call(
    `/api/projects/${created.id}/signing`,
    { action: 'preview', identitySha1: issuedSha, bundle: 'build/Demo.app' },
    400
  );
  const local = await call(`/api/projects/${created.id}/signing`, {
    action: 'preview',
    identitySha1: selfSha,
    bundle: 'build/Demo.app'
  });
  assert.equal(local.identityKind, 'self-signed');
  assert.match(local.identityNote, /trusted only by this Mac/);
  assert.deepEqual(local.command.slice(0, 3), ['--force', '--sign', selfSha]);
  const input = { identitySha1: dev, bundle: 'build/Demo.app', entitlements: 'app.entitlements' };
  await call(`/api/projects/${created.id}/signing`, { action: 'preview', ...input, identitySha1: distribution }, 400);
  await call(`/api/projects/${created.id}/signing`, { action: 'preview', ...input, bundle: '../Other.app' }, 400);
  const preview = await call(`/api/projects/${created.id}/signing`, { action: 'preview', ...input });
  assert.equal(preview.identityName, 'Apple Development: Test Owner (TEAM123456)');
  assert.deepEqual(preview.riskyEntitlements, []);
  const approve = { action: 'approve', ...input, entitlementsSha256: preview.entitlementsSha256 };
  await call(`/api/projects/${created.id}/signing`, { ...approve, expectedUpdatedAt: created.updatedAt }, 400);
  await call(
    `/api/projects/${created.id}/signing`,
    { ...approve, entitlementsSha256: 'x', approve: true, expectedUpdatedAt: created.updatedAt },
    409
  );
  const saved = await call(`/api/projects/${created.id}/signing`, {
    ...approve,
    approve: true,
    expectedUpdatedAt: created.updatedAt
  });
  assert.equal(saved.signing.status, 'approved');
  assert.equal(saved.signing.identitySha1, dev);
  const restored = structuredClone(saved);
  assert.ok(suspendRestoredAuthority(restored, 'now').includes('code signing'));
  assert.equal(restored.signing.status, 'revoked');
  const revoked = await call(`/api/projects/${created.id}/signing`, {
    action: 'revoke',
    expectedUpdatedAt: saved.updatedAt
  });
  assert.equal(revoked.signing.status, 'revoked');
});

test('an approved self-signed identity signs too, and must still be the same kind', async t => {
  const root = await project(t);
  t.after(() => rm(root + '-data', { recursive: true, force: true }));
  const run = settings =>
    runVerification({
      project: {
        path: root,
        signing: settings,
        testProfile: { version: 1, commands: [{ name: 'Build', kind: 'build', argv: ['/usr/bin/true'] }] }
      },
      outputDirectory: join(root + '-data', 'run'),
      signedDirectory: join(root + '-data', 'signed'),
      signal: new AbortController().signal,
      onEvent: () => {},
      signingExec: fakeTools(),
      commandImpl: async () => ({ passed: true, exitCode: 0, log: 'ok', error: '' })
    });
  const local = {
    ...signing(root),
    identitySha1: selfSha,
    identityName: 'Local Test Signing',
    identityKind: 'self-signed'
  };
  assert.equal((await run(local)).report.passed, true);
  const { report } = await run({ ...local, identityKind: 'apple-development' });
  assert.equal(report.passed, false);
  assert.match(report.checks.find(c => c.kind === 'code-signing').error, /no longer in your keychain/);
});

test('Apple Development identities macOS will not sign with are listed with the reason and the fix', async () => {
  const untrusted = 'C'.repeat(40),
    expired = 'D'.repeat(40);
  const all = `${allIdentities}\n  5) ${untrusted} "Apple Development: New Cert (TEAM123456)" (CSSMERR_TP_NOT_TRUSTED)\n  6) ${expired} "Apple Development: Old Cert (TEAM123456)" (CSSMERR_TP_CERT_EXPIRED)`;
  const exec = async (_file, args) => ({ code: 0, output: args.includes('-v') ? identities : all });
  const unusable = await listUnusableIdentities({ exec });
  assert.deepEqual(
    unusable.map(item => [item.name, item.status]),
    [
      ['Apple Development: New Cert (TEAM123456)', 'CSSMERR_TP_NOT_TRUSTED'],
      ['Apple Development: Old Cert (TEAM123456)', 'CSSMERR_TP_CERT_EXPIRED']
    ]
  );
  assert.match(unusable[0].reason, /WWDR G3 intermediate/);
  assert.match(unusable[1].reason, /expired/);
});

test('AU-19: exact-build recovery signs the same inputs and refuses drift without a rebuild', async t => {
  const root = await project(t),
    data = root + '-data';
  t.after(() => rm(data, { recursive: true, force: true }));
  const executable = 'build/Demo.app/Contents/MacOS/demo';
  const view = {
    path: root,
    signing: signing(root),
    testProfile: {
      version: 1,
      sources: ['source.txt'],
      targets: [executable],
      commands: [{ name: 'Build', kind: 'build', argv: ['build'] }],
      native: { executable }
    }
  };
  let builds = 0;
  const verify = (id, previousCheck = null) =>
    runVerification({
      project: view,
      outputDirectory: join(data, id),
      signedDirectory: join(data, 'signed', id),
      signal: new AbortController().signal,
      onEvent: () => {},
      signingExec: fakeTools(),
      previousCheck,
      requiredEvidence: previousCheck ? { reason: 'Signed build 44', nextAction: 'Save native report' } : null,
      commandImpl: async (_argv, { output, native }) => {
        if (!native) builds++;
        else
          await writeFile(
            join(output, 'report.json'),
            JSON.stringify({
              format: 'peyton-native-smoke',
              passed: true,
              build: '44',
              checks: [{ name: 'opens', passed: true }]
            })
          );
        return { passed: true, exitCode: 0, log: 'ok', error: '' };
      }
    });
  const first = await verify('first');
  const previous = { id: 'first', status: 'succeeded', context: { project: view }, report: first.report };
  const replay = await verify('second', previous);
  assert.ok(replay.report.passed, JSON.stringify(replay.report.checks));
  assert.equal(replay.report.checks[0].kind, 'retained-build');
  await writeFile(join(root, 'build/Demo.app/Contents/Info.plist'), 'changed');
  assert.equal((await verify('third', previous)).report.passed, false);
  await writeFile(join(root, executable), 'changed');
  assert.equal((await verify('fourth', previous)).report.passed, false);
  assert.equal(builds, 1);
});

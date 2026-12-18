import { createHash } from 'node:crypto';
import { connectorProbe } from './connector-compatibility.mjs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { activeSigning, systemTool } from './code-signing.mjs';
import { connectorGrant, requireConnectorFixtures, verifyConnectorSnapshot } from './app-connector.mjs';
import { bundleIdentity } from './live-confirmation.mjs';
import { bundleHash } from './desktop-recordings.mjs';
import { sameCandidateFiles } from './verification.mjs';
import { retainCandidate } from './verified-candidate.mjs';
import { routeMessage } from './verification-routing.mjs';
import { fail, now } from './store.mjs';

const changed = () => fail('The project, approval or tested candidate changed. Recheck the working copy.', 409);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tests = checks =>
  checks
    .filter(c => c.kind === 'test' && c.passed && c.tests?.status === 'observed')
    .reduce((n, c) => n + c.tests.count, 0);

// A request for signed evidence does not grant signing authority. Only the
// existing owner-approved operation for this project's native target applies.
export function signingPlan(p, t, copy, route) {
  const signing = activeSigning(p),
    profile = p.testProfile;
  if (
    route?.kind !== 'signed-build' ||
    p.autonomy !== 'L4' ||
    p.isolation !== 'ticket' ||
    !p.integration ||
    p.folderAccess?.mode !== 'read-write' ||
    p.folderAccess.path !== p.path ||
    !signing ||
    signing.approvedBy !== 'owner' ||
    !/^[0-9a-f]{40}$/i.test(signing.identitySha1) ||
    !profile?.enabled ||
    profile.autoVerify === false ||
    profile.checkAfterBuild === false ||
    profile.browser ||
    (profile.ticketIds?.length && !profile.ticketIds.includes(t.id)) ||
    !profile.native?.executable?.startsWith(signing.bundle + '/Contents/MacOS/') ||
    !profile.targets?.includes(profile.native.executable) ||
    !profile.commands?.some(c => c.kind === 'build') ||
    !profile.commands.some(c => c.kind === 'test') ||
    !copy.passed ||
    !copy.bundle?.sha256 ||
    basename(signing.bundle) !== copy.bundle.name ||
    !copy.checkpoint?.sha ||
    !copy.source ||
    !copy.reviewRunId ||
    !copy.plan ||
    copy.projectId !== p.id ||
    t.projectId !== p.id ||
    copy.plan.ticketId !== t.id ||
    copy.plan.revision !== t.revision ||
    !copy.checks?.every(c => c.passed) ||
    !(tests(copy.checks) > 0)
  )
    return;
  const grant = t.appConnector && connectorGrant(p, t);
  if (
    t.appConnector &&
    (!grant ||
      grant.appConnector.identitySha1 !== signing.identitySha1 ||
      grant.id !== t.appConnector.grantId ||
      t.appConnector.revision !== t.revision)
  )
    return;
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        p.id,
        p.path,
        signing,
        profile,
        copy.plan,
        copy.checkpoint,
        copy.source,
        copy.pinned,
        copy.reviewRunId,
        copy.bundle,
        copy.verification?.evidence
      ])
    )
    .digest('hex');
  return { key, flow: grant?.appConnector?.flow, connector: !!grant };
}

export function preparedRoute(copy, plan) {
  const prepared = copy.preparation;
  const prior = copy.verification;
  if (prepared?.key !== plan.key) return prior.route;
  if (prepared.status !== 'passed') {
    const active = prepared.status === 'pending';
    return {
      kind: 'signing-held',
      owner: 'Peyton',
      title: active ? 'Signed preparation has no result' : 'Signed candidate unavailable',
      detail: prepared.reason || 'The signing attempt is running or was interrupted.',
      next: 'The original copy is preserved. Peyton will not repeat this attempt automatically.'
    };
  }
  const authority = prior.evidence?.connector?.authority;
  const needsGrant = authority === 'spent' || authority === 'unavailable';
  const build = prepared.bundle.build;
  return {
    kind: needsGrant ? 'permission' : 'connector',
    owner: needsGrant ? 'You' : 'Peyton',
    boundary: !!prior.route.boundary,
    title: 'Signed Build ' + build + ' passed local checks',
    next: needsGrant
      ? 'A new one-time permission is needed for the live app check on Build ' +
        build +
        '. The earlier operation cannot be reused.'
      : 'Peyton must check the live permission and target before the app can perform the operation.',
    detail: [
      'Peyton rebuilt the same Git copy as Build ' +
        copy.bundle.build +
        ' and verified the approved signature and sandboxed native checks.',
      prior.evidence?.connector?.historicalBuild &&
        'The earlier app check on Build ' + prior.evidence.connector.historicalBuild + ' does not cover this build.',
      prior.route.boundary && 'Direct access outside the launcher still needs review.',
      'No live action ran.'
    ]
      .filter(Boolean)
      .join(' ')
  };
}

export async function checkSignedIdentity(app, p, bundle, build, plan, signal) {
  const identity = bundleIdentity({ path: dirname(bundle) }, basename(bundle));
  if (identity.build !== build) throw changed();
  const exec = app.verificationOptions?.signingExec ?? systemTool;
  const signer = p.signing.identitySha1;
  if (plan.connector)
    await verifyConnectorSnapshot({ bundle, identity }, signer, (file, args) => exec(file, args, { signal }));
  else {
    const verified = await exec(
      '/usr/bin/codesign',
      ['--verify', '--deep', '--strict', '-R', '=certificate leaf = H"' + signer + '"', bundle],
      { signal }
    );
    if (verified.code !== 0) throw fail('The app does not match the approved signing identity.', 409);
  }
  return identity;
}

// Rebuild from the exact managed tree. Project commands never receive the
// retained candidate, host signing directory, account grants or live data.
export async function prepareSignedCopy(app, p, t, copy, plan, signal, current, validate, testCopy) {
  const { store, sourceControl } = app;
  current();
  await validate();
  current();
  if (
    !same(copy, store.get('local_settings', copy.id)) ||
    copy.preparation?.key === plan.key ||
    !same(plan, signingPlan(p, t, copy, copy.verification.route))
  )
    throw changed();
  const pending = store.put('local_settings', {
    ...copy,
    preparation: { key: plan.key, status: 'pending', at: now() }
  });
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-signed-')));
  const root = join(dir, 'source'),
    signedDirectory = join(dir, 'approved'),
    kept = join(signedDirectory, copy.bundle.name);
  const project = { ...p, path: root, permissions: [], signing: { ...p.signing, projectPath: root } };
  const guard = () => {
    signal.throwIfAborted();
    current();
    if (
      !same(store.get('local_settings', copy.id), pending) ||
      !same(p, store.get('projects', p.id)) ||
      !same(t, store.get('tickets', t.id))
    )
      throw changed();
  };
  const inputs = async () => {
    await validate();
    if ((await sourceControl.candidate(p, root))?.hash !== copy.source) throw changed();
    guard();
  };
  const save = preparation => {
    const next = { ...copy, preparation };
    const route = preparedRoute(next, plan);
    return store.put('local_settings', { ...next, verificationRoute: route, message: routeMessage(route) });
  };
  try {
    await sourceControl.reconciliation(p, t, copy.plan, {
      pinned: copy.pinned,
      expected: copy.checkpoint.sha,
      correction: copy.correction,
      checkout: root,
      sourceHash: copy.source
    });
    await inputs();
    const exec = app.verificationOptions?.signingExec ?? systemTool;
    let signing = false,
      smokeHash;
    const candidateGuard = {
      async beforeSigning(checks) {
        if (
          !checks.every(c => c.passed) ||
          !checks.some(c => c.kind === 'build') ||
          !(tests(checks) >= tests(copy.checks))
        )
          throw fail('Project tests lost coverage. Signing stopped.', 409);
        await inputs();
      },
      async smokeCopy(path) {
        guard();
        if (!signing || !path) throw changed();
        const sha = await bundleHash(kept);
        if ((smokeHash && sha !== smokeHash) || sha !== (await bundleHash(path))) throw changed();
        smokeHash = sha;
      }
    };
    const signingExec = async (file, args, options) => {
      if (file === '/usr/bin/codesign' && args[0] === '--force') {
        if (signing || args[2] !== p.signing.identitySha1) throw changed();
        await inputs();
        signing = true;
      }
      guard();
      return exec(file, args, options);
    };
    const { report, checks } = await testCopy(
      app,
      project,
      root,
      join(dir, 'results'),
      copy.source,
      copy.checks,
      copy.ticketIds.map(id => store.get('tickets', id)),
      signal,
      guard,
      { candidateGuard, signingExec, signedDirectory, ...(copy.correction?.contract ? { connectorProbe } : {}) }
    );
    const smoke = report.checks.find(c => c.kind === 'native-smoke' && c.passed);
    const signature = report.checks.find(c => c.kind === 'code-signing' && c.passed);
    if (
      !smoke?.nativeBuild ||
      smoke.nativeBuild === copy.bundle.build ||
      signature?.signedPath !== kept ||
      signature.identitySha1 !== p.signing.identitySha1 ||
      !smokeHash ||
      smokeHash !== (await bundleHash(kept)) ||
      report.managedSource !== copy.source ||
      !(await sameCandidateFiles(project, report))
    )
      throw changed();
    if (plan.connector) await requireConnectorFixtures(kept, report.checks, plan.flow);
    const identity = await checkSignedIdentity(app, p, kept, smoke.nativeBuild, plan, signal);
    await inputs();
    const bundle = await retainCandidate(app.dataDir, signedDirectory, p, report, true);
    if (!bundle || bundle.sha256 !== smokeHash) throw changed();
    await inputs();
    return save({
      key: plan.key,
      status: 'passed',
      at: now(),
      bundle,
      checks,
      sha: copy.checkpoint.sha,
      source: copy.source,
      appHash: identity.sha256,
      connectorFixture: !!smoke.connectorFixturePassed,
      saveAsFixture: !!smoke.connectorSaveAsFixturePassed
    });
  } catch (error) {
    if (same(store.get('local_settings', copy.id), pending)) {
      save({
        key: plan.key,
        status: 'held',
        at: now(),
        reason: signal.aborted
          ? 'Signing was interrupted.'
          : error.status === 409
            ? error.message
            : 'Could not prepare or verify the signed candidate.'
      });
    }
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

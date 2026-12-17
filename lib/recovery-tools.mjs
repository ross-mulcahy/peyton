import { nativeContract, checkContinuity } from './native-checks.mjs';
import { auditNative } from './native-audit.mjs';
import { compose } from './integration.mjs';
import { activeSigning } from './code-signing.mjs';
import { sameCheck } from './native-evidence.mjs';
import { passingChecks } from './verification.mjs';
import { ticketView } from './ticket-folder.mjs';
import { verifySelectedClips } from './desktop-recordings.mjs';
import { nativeRequest } from './native-recovery.mjs';
import { digest } from './blocker-plan.mjs';

const pass = evidence => ({ status: 'passed', evidence });
const failed = { status: 'failed' };
const integer = n => Number.isSafeInteger(n) && n >= 0;

// Never trust a verifier's "passed" flag alone. Keep only the public fields
// defined by these contracts. No host paths, command output or environment.
export function comparisonProof(report, base, controls) {
  const { first, successor, probes } = report ?? {};
  if (
    report?.passed !== true ||
    !first ||
    !successor ||
    !probes ||
    !/^\d{1,12}$/.test(base) ||
    ![first, successor].every(
      b =>
        typeof b.build === 'string' &&
        /^\d{1,12}$/.test(b.build) &&
        typeof b.cdhash === 'string' &&
        /^[a-f0-9]{40}$/.test(b.cdhash)
    ) ||
    Number(first.build) !== Number(base) + 1 ||
    Number(successor.build) !== Number(first.build) + 1 ||
    first.cdhash === successor.cdhash ||
    !Array.isArray(controls) ||
    controls.length < 3 ||
    controls.length > 12 ||
    new Set(controls.map(c => c.id)).size !== controls.length ||
    Object.keys(probes).length !== controls.length ||
    controls.filter(c => c.exit === 0).length < 2 ||
    !controls.some(c => c.exit !== 0)
  )
    return failed;
  const results = [];
  for (const c of controls) {
    const p = probes[c.id];
    if (
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(c.id) ||
      p?.passed !== true ||
      p.exitCode !== c.exit ||
      !integer(c.exit) ||
      !p.output ||
      p.output.op !== c.op ||
      !Number.isSafeInteger(p.output.osstatus) ||
      (c.exit === 0) !== (p.output.osstatus === 0) ||
      !c.allowed.some(([label, code]) => label === p.output.status && code === p.output.osstatus)
    )
      return failed;
    results.push({ id: c.id, exit: p.exitCode, code: p.output.osstatus });
  }
  return pass({ builds: [first, successor].map(b => ({ build: b.build, cdhash: b.cdhash })), probes: results });
}
export function auditProof(report, locations) {
  if (
    !Array.isArray(locations) ||
    !locations.length ||
    locations.length > 12 ||
    !report ||
    Object.keys(report).length !== locations.length ||
    new Set(locations).size !== locations.length
  )
    return failed;
  const counts = [];
  for (const location of locations) {
    const item = report[location];
    if (
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(location) ||
      !item ||
      !integer(item.files) ||
      !item.files ||
      ['missing', 'candidates', 'readErrors', 'symlinksSkipped'].some(k => item[k] !== 0)
    )
      return failed;
    counts.push({ location, files: item.files, candidates: 0, missing: 0, readErrors: 0, symlinksSkipped: 0 });
  }
  return pass({ counts });
}

// Contract for other operator-defined checks. Compare independent expected
// observations without persisting result values or accepting a pass flag.
export function observationProof(report, expected) {
  if (
    !expected ||
    typeof expected !== 'object' ||
    Array.isArray(expected) ||
    !report?.observations ||
    Array.isArray(report.observations)
  )
    return failed;
  const names = Object.keys(expected);
  if (!names.length || names.length > 32 || Object.keys(report.observations).length !== names.length) return failed;
  for (const name of names) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(name) ||
      ['success', 'passed', 'ok'].includes(name.toLowerCase()) ||
      !['boolean', 'number'].includes(typeof expected[name]) ||
      !Object.hasOwn(report.observations, name) ||
      report.observations[name] !== expected[name]
    )
      return failed;
  }
  return pass({ matched: names.length });
}

export function recoveryTools(app, project, ticket, plan, signal) {
  const view = ticketView(project, ticket);
  const history = () => app.store.where('runs', 'ticketId', ticket.id);
  const signing = activeSigning(project);
  let verified, prior;
  const tools = [
    {
      id: 'saved-verification',
      proves: 'snapshot',
      requires: [],
      run: async () => {
        verified = await passingChecks(view, ticket, history());
        prior = history().find(r => r.id === verified?.runId);
        const builds = nativeRequest(ticket.executionBlocker).builds;
        if (!verified || !sameCheck(prior, view, ticket) || builds.some(n => n !== verified.nativeBuild)) return failed;
        return pass({
          source: verified.source,
          targets: verified.targets,
          build: verified.nativeBuild,
          runId: verified.runId
        });
      }
    },
    {
      id: 'saved-signature',
      proves: 'signature',
      requires: ['snapshot'],
      run: async () => {
        const signed = prior.report.checks.find(c => c.kind === 'code-signing' && c.passed);
        return signing && signed?.identitySha1 === signing.identitySha1
          ? pass({ build: verified.nativeBuild })
          : failed;
      }
    },
    {
      id: 'saved-recordings',
      proves: 'recording',
      requires: ['snapshot'],
      run: async () => {
        const clips = await verifySelectedClips(app, project, [{ ticketId: ticket.id }]);
        return clips.has(ticket.id) ? pass({ count: clips.get(ticket.id).length }) : { status: 'unavailable' };
      }
    }
  ];
  const spec = plan.needs.join('+') === 'transition+audit' && nativeContract(app, project, ticket);
  if (spec) {
    const guard = async () => {
      signal.throwIfAborted();
      if (
        app.closing ||
        app.maintenance ||
        app.queue.preferences().paused ||
        verified?.source !== spec.source ||
        verified.targets !== spec.targets ||
        verified.nativeBuild !== spec.build ||
        verified.runId !== spec.runId ||
        digest(
          nativeContract(app, app.store.get('projects', project.id), app.store.get('tickets', ticket.id)) ?? null
        ) !== digest(spec) ||
        (await compose(view, [])) !== spec.tree
      )
        throw Error('Native verification changed.');
    };
    tools.push(
      {
        id: 'native-keychain-continuity',
        proves: 'transition',
        requires: ['signature'],
        run: async () => pass(await checkContinuity(app, project, ticket, spec, signal, guard))
      },
      {
        id: 'native-credential-audit',
        proves: 'audit',
        requires: ['signature'],
        run: async () => {
          await guard();
          return auditProof(await auditNative(view, spec, signal), ['build', 'logs', 'preferences']);
        }
      }
    );
  }
  // Only the host registers capabilities at startup. The HTTP client and
  // project may supply neither a command nor an execution grant.
  for (const grant of app.recoveryGrants ?? []) {
    if (
      !['transition', 'audit', 'investigation'].includes(grant.fact) ||
      grant.projectId !== project.id ||
      grant.ticketId !== ticket.id ||
      grant.revision !== ticket.revision ||
      grant.runId !== plan.sourceRunId ||
      grant.root !== view.path ||
      !grant.available() ||
      !/^[-a-z0-9]{1,48}$/.test(grant.method)
    )
      continue;
    if (grant.files) {
      const match = (paths, expected) => digest(paths.map(path => [path, grant.files[path]])) === expected;
      if (!match(project.testProfile.sources, grant.source) || !match(project.testProfile.targets, grant.targets))
        continue;
    }
    const transition = grant.fact === 'transition';
    if (transition && (!signing || signing.identitySha1 !== grant.identitySha1 || signing.entitlements)) continue;
    tools.push({
      id: 'local-' + grant.fact + '-' + grant.method,
      proves: grant.fact,
      requires: transition ? ['signature'] : ['snapshot'],
      run: async () => {
        if (
          !grant.available() ||
          signal.aborted ||
          grant.source !== verified.source ||
          grant.targets !== verified.targets ||
          grant.build !== verified.nativeBuild
        )
          return { status: 'unavailable' };
        const validate = result =>
          grant.fact === 'investigation'
            ? observationProof(result, grant.expected)
            : transition
              ? comparisonProof(result, verified.nativeBuild, grant.controls)
              : auditProof(result, grant.locations);
        const result = await grant.execute(signal, validate);
        return result?.unavailable ? { status: 'unavailable' } : validate(result);
      }
    });
  }
  return {
    tools,
    spec,
    stable: async () => {
      if (spec && digest(nativeContract(app, project, ticket) ?? null) !== digest(spec)) return false;
      if (!verified) return true;
      return digest(verified) === digest(await passingChecks(view, ticket, history()));
    }
  };
}

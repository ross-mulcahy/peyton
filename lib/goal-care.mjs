import { fleetCapacity } from './goal-fleet.mjs';
import { goalStepLimit } from './browser-verification.mjs';
import { eligibleExtraction, extractionBaseline } from './goal-evolution.mjs';
import { familyRequest } from './goal-membership.mjs';
import { architectureOpportunities, architectureGoal, architectureRequest } from './goal-architecture.mjs';
import { journeyMetric, journeySignal } from './goal-journey.mjs';
import { launchedProjects, portfolioBusy, portfolio, portfolioRequest, compareFamilies } from './goal-portfolio.mjs';
import {
  productSignal,
  reviewProduct,
  outcomeView,
  renewalAt,
  productFocus,
  activePolicy,
  protectedUntil,
  revisitTrial
} from './goal-renewal.mjs';
import { guardrailFor, recentTrials, trialSummary, trialView } from './goal-trials.mjs';
import { observeUsage, sustainedDeclines, usageView } from './goal-watch.mjs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail, id } from './store.mjs';
import { priorBuild, startGoal } from './goal-delivery.mjs';
import { goalSnapshot } from './preview.mjs';
import { goalBrowserProfile } from './goal-browser.mjs';
import { browserCheck } from './verification.mjs';
import { copyTrackedSnapshot, treeFingerprint } from './ticket-workspace.mjs';
import {
  archiveFeature,
  planFeatures,
  planningWorker,
  shippedSignals,
  overlapsDelivery,
  pausedProposal
} from './goal-features.mjs';
import { roadmapRequest } from './goal-structure.mjs';
import { guestRoot } from './guest.mjs';
import {
  backlogFor,
  backlogView,
  editBacklog,
  improvementGoal,
  journeyMeasures,
  planImprovements
} from './goal-backlog.mjs';
import { recoveryReports } from './guest-sites.mjs';

const day = 86400000;
const interval = 6 * 3600000;
const key = id => 'goal-care:' + id;
const releaseRef = ({ p, mission }) => ({ id: p.id, runId: mission.runId, hash: mission.delivery.hash });
const matchesRelease = ({ p, mission }, ref) =>
  ref?.id === p.id && ref.runId === mission.runId && ref.hash === mission.delivery.hash;
// Rebuilding the same bytes under a new mission cannot extend an existing
// comparison. Older unscoped outcomes still use the predecessor checks.
const trialDelivery = (row, measurement) =>
  measurement?.trialScope && !matchesRelease(row, measurement.trialScope) ? null : row.mission.delivery.hash;
const eligible = p =>
  p?.workspace === 'personal' &&
  p.goalHandedOff !== true &&
  p.goalSelfHosted === true &&
  p.goalProject === true &&
  p.goalApi === true &&
  p.goalPersistent === true &&
  p.goalWeb === true &&
  !p.deletedAt &&
  !p.restoredAt &&
  !p.goalCloud;

// Follow only an unambiguous chain of delivered snapshots. A running
// revision owns the next slot, even while the old one is still serving.
function families(store) {
  const all = store.all('projects').filter(eligible);
  if (!all.length) return [];
  const settings = new Map(store.all('local_settings').map(row => [row.id, row]));
  const children = new Map();
  for (const p of all) {
    if (!p.previousProjectId) continue;
    const list = children.get(p.previousProjectId) ?? [];
    list.push(p);
    children.set(p.previousProjectId, list);
  }
  const rows = [];
  for (const root of all.filter(p => !p.previousProjectId)) {
    const state = settings.get(key(root.id)) ?? { id: key(root.id), enabled: false };
    if (state.handedOff) continue;
    let p = root;
    for (;;) {
      const mission = settings.get('autopilot:' + p.id);
      if (mission?.status !== 'finished' || mission.projectId !== p.id || !mission.delivery?.hash || !mission.runId)
        break;
      const next = (children.get(p.id) ?? []).filter(child => {
        const childMission = settings.get('autopilot:' + child.id);
        if (!childMission && child.goalFamilyId && state.followUpId === child.id) {
          const scope = store.where('runs', 'projectId', child.id).find(r => r.goal);
          if (scope && scope.status !== 'running' && !scope.imported) return false;
        }
        return !child.goalError && (!childMission || ['finished', 'running'].includes(childMission.status));
      });
      if (next.length > 1 || (next.length && next[0].initialTree !== mission.delivery.hash)) break;
      if (!next.length || settings.get('autopilot:' + next[0].id)?.status !== 'finished') {
        rows.push({
          root: root.id,
          p,
          mission,
          inFlight: next[0]?.id,
          state: { ...state, backlog: backlogFor(state, p.id), briefFor: p.id, brief: null }
        });
        break;
      }
      p = next[0];
    }
  }
  return rows;
}

// Replay only the verified declarative journey, on a fresh isolated copy.
// No production cookie, customer records or untrusted test commands.
export async function replayDelivery(app, p, signal) {
  const verified = await goalSnapshot(app, p.id, { workspace: 'personal' });
  const prior = await priorBuild(app, p.id, 'personal');
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'peyton-care-'));
  try {
    const root = await mkdtemp(join(temp, 'app-'));
    await copyTrackedSnapshot(prior.path, root, prior.files);
    const config = await goalBrowserProfile(root, prior.files);
    const result = await browserCheck(config, {
      root,
      output: temp,
      signal,
      onEvent: () => {},
      measureLayout: true,
      goalDeployment: true,
      goalApi: true
    });
    if (!verified.current() || signal.aborted) throw Error('Stale check');
    if (result.passed && config.viewports.every(v => result.viewports.some(r => r.name === v.name && r.passed)))
      return {
        status: 'passed',
        opportunities: architectureOpportunities(verified.files),
        hints: shippedSignals(verified.files),
        measures: journeyMeasures(config.steps, result.viewports),
        web: treeFingerprint(
          Object.fromEntries(Object.entries(prior.files).filter(([path]) => path.startsWith('web/')))
        )
      };
    const failed = result.checks.find(c => !c.passed);
    if (failed && ['desktop', 'mobile'].includes(failed.viewport)) {
      const index = result.checks.filter(c => c.viewport === failed.viewport).indexOf(failed);
      if (index >= 0 && index < goalStepLimit) return failed.viewport + ' step ' + (index + 1);
    }
    return 'unavailable';
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export function createGoalCare(
  app,
  {
    clock = Date.now,
    replay = replayDelivery,
    launch = startGoal,
    readSites = (now = clock()) => (app.dataDir === guestRoot + '/data' ? recoveryReports(undefined, now) : new Map())
  } = {}
) {
  const { store } = app;
  let timer, pending, checking, planning;
  const controller = new AbortController();
  const stamp = () => new Date(clock()).toISOString();
  const busy = (root = null, settling = false) =>
    controller.signal.aborted ||
    app.closing ||
    app.maintenance ||
    app.writesInFlight ||
    portfolioBusy(app, root, settling) ||
    app.queue.preferences().paused;
  const remaining = at => (!at || clock() - Date.parse(at) >= day ? 1 : 0);
  const roadmapStatus = (s, inFlight) => {
    if (!s.roadmap) return 'off';
    if (planning?.id === s.id) return 'planning';
    if (inFlight && s.assessment?.key === 'feature') return 'building';
    if (s.backlog.some(b => b.kind === 'feature')) return 'planned';
    if (s.roadmapStatus === 'unavailable') return 'unavailable';
    if (s.roadmapStatus === 'pending' || !s.roadmapAt) return 'pending';
    return 'complete';
  };
  // The event trail follows the family across verified updates. Keep only
  // host-selected labels and times, never raw errors, credentials or user goals.
  const save = (s, changes) => {
    const history = s.history ?? [];
    const events = [];
    const log = detail => events.push({ at: stamp(), detail });
    if (changes.enabled === false) log('Maintenance paused.');
    else if (changes.enabled && !s.enabled) log('Maintenance enabled.');
    if (changes.backlog?.some(item => item.kind === 'brief' && !s.backlog.some(b => b.id === item.id)))
      log('Improvement queued.');
    if (changes.recoveryPhase === 'resolved' && s.recoveryPhase !== 'resolved')
      log('Production repair confirmed by two healthy checks.');
    if (changes.outcome) log(changes.outcome);
    if (changes.projectId === s.followUpId && s.followUpId) log('Follow-up delivered.');
    if (changes.siteStatus === 'rolled_back' && s.siteStatus !== 'rolled_back')
      log('Site rolled back to a previously healthy release.');
    if (changes.detail && (changes.detail !== s.detail || changes.projectId !== s.projectId)) log(changes.detail);
    store.put('local_settings', {
      ...s,
      ...changes,
      history: [...history, ...events].slice(-12),
      generation: (s.generation ?? 0) + 1
    });
  };
  function configure({
    projectId,
    enabled,
    brief,
    append = false,
    dismiss = undefined,
    roadmap = undefined,
    continuous = undefined,
    renew = false
  }) {
    if (
      typeof enabled !== 'boolean' ||
      typeof renew !== 'boolean' ||
      (continuous !== undefined && (typeof continuous !== 'boolean' || roadmap !== true)) ||
      (roadmap !== undefined && (typeof roadmap !== 'boolean' || !enabled)) ||
      (renew && (roadmap !== true || brief !== undefined || dismiss !== undefined)) ||
      typeof append !== 'boolean' ||
      (append && brief === undefined) ||
      (dismiss !== undefined && (!enabled || brief !== undefined || typeof dismiss !== 'string')) ||
      (brief !== undefined && (!enabled || typeof brief !== 'string' || !brief.trim() || brief.length > 1000))
    )
      throw fail('Choose maintenance and a short improvement brief.');
    const row = families(store).find(x => x.p.id === projectId);
    if (!row) throw fail('Choose the latest finished Personal self-hosted build.', 409);
    const s = row.state;
    if ((brief || dismiss !== undefined || roadmap !== undefined) && (row.inFlight || planning?.id === s.id))
      throw fail('Wait for the current follow-up.', 409);
    if (renew && (!remaining(s.roadmapAt) || !['complete', 'unavailable'].includes(roadmapStatus(s, false))))
      throw fail('Wait for the current roadmap and daily planning allowance.', 409);
    if (!enabled && planning?.id === s.id) planning.controller.abort();
    const edits = editBacklog(s, { brief, append, dismiss, queuedAt: stamp() });
    if (roadmap === false) edits.backlog = edits.backlog.filter(b => b.kind !== 'feature');
    save(s, {
      enabled,
      ...edits,
      ...(roadmap === undefined ? {} : { roadmap }),
      ...(continuous === undefined ? {} : { continuous }),
      ...(roadmap === false
        ? { roadmapStatus: 'off', continuous: false }
        : renew || (roadmap && !s.roadmap)
          ? { roadmapStatus: 'pending', dryCycles: 0 }
          : {}),
      nextAt: 0
    });
    return { enabled };
  }
  const pool = (rows = families(store)) => {
    const settings = store.all('local_settings');
    const launching = launchedProjects(app);
    const initial = settings.filter(
      s =>
        s.id.startsWith('goal-care:') &&
        s.initialWorkers &&
        (launching.has(s.id.slice(10)) ||
          settings.some(m => m.id === 'autopilot:' + s.id.slice(10) && m.status === 'running'))
    ).length;
    const capacity = fleetCapacity(app);
    const pool = portfolio(settings, rows, clock(), capacity.workers, initial);
    return { ...pool, summary: { ...pool.summary, ...(capacity.configured ? { fleet: capacity } : {}) } };
  };
  function snapshot() {
    const rows = families(store);
    const capacity = pool(rows);
    const output = {};
    for (const row of rows) {
      const { p, state: s, inFlight, mission } = row;
      const current = s.projectId === p.id;
      const status = !s.enabled
        ? s.enabled === false && s.generation
          ? 'paused'
          : 'off'
        : checking === p.id
          ? 'checking'
          : inFlight
            ? 'repairing'
            : current
              ? (s.status ?? 'watching')
              : s.followUpId === p.id
                ? 'delivered'
                : 'watching';
      const briefCount = s.backlog.filter(b => b.kind === 'brief').length;
      const deadline =
        current &&
        s.enabled &&
        s.continuous &&
        protectedUntil(s.productOutcome, trialDelivery(row, s.productOutcome), clock());
      output[p.id] = {
        enabled: s.enabled,
        roadmap: !!s.roadmap,
        continuous: !!s.continuous,
        cycleCount: s.cycleCount ?? (s.roadmapAt ? 1 : 0),
        renewAt:
          s.enabled && !inFlight && !s.backlog.length && s.productOutcome?.status !== 'measuring' && !deadline
            ? renewalAt(s)
            : null,
        measurementUntil: deadline ? new Date(deadline).toISOString() : null,
        allocation: capacity.allocation(row),
        architecture: mission.delivery.architecture ?? null,
        journey: current ? (s.journey ?? null) : null,
        productSignal: current ? (s.productSignal ?? null) : null,
        productOutcome: outcomeView(s.productOutcome),
        productHistory: s.productHistory ?? [],
        productTrials: recentTrials(s.productTrials, clock()).map(trialView),
        productWatch:
          current && s.continuous && s.productWatch?.runId === mission.runId
            ? usageView(s.productWatch, mission.delivery.hash, clock())
            : [],
        productPolicy: activePolicy(s, clock()),
        roadmapStatus: roadmapStatus(s, inFlight),
        roadmapAt: s.roadmapAt ?? null,
        roadmapRemaining: remaining(s.roadmapAt),
        roadmapUsage: s.roadmapUsage ?? null,
        roadmapArchive: s.roadmapArchive ?? [],
        status,
        remaining: remaining(s.startedAt),
        incidentRemaining: remaining(s.incidentAt),
        recoveryPhase: current ? (s.recoveryPhase ?? null) : s.awaitingLive ? 'verifying' : null,
        briefPending: !!briefCount,
        briefCount,
        backlog: backlogView(s.backlog),
        inFlight: !!inFlight,
        history: s.history ?? [],
        ...(current ? { checkedAt: s.checkedAt, detail: s.detail, followUpId: s.followUpId } : {})
      };
    }
    return output;
  }
  async function check() {
    if (busy()) return;
    const rows = families(store).filter(r => r.state.enabled && !r.inFlight);
    if (!rows.length) return;
    // The health check can predate today's UTC counters. Pin each window to
    // its actual read time, even if replay spans a date boundary.
    const measuredAt = clock();
    const sites = readSites(measuredAt);
    const live = (r, reports = sites) => {
      const site = reports.get(r.root);
      if (matchesRelease(r, site)) return site;
    };
    const due = r =>
      r.state.projectId !== r.p.id ||
      !(r.state.nextAt > clock()) ||
      r.state.siteStatus !== live(r)?.status ||
      r.state.sitePhase !== live(r)?.phase;
    const incidentFor = site => site?.status === 'rolled_back' || (site?.status === 'blocked' && site.confirmed);

    const row = rows.filter(due).sort((a, b) => compareFamilies(a, b, r => incidentFor(live(r))))[0];
    if (!row) return;
    const { p, state: s, mission } = row;
    const current = () =>
      !busy(row.root) &&
      families(store).some(
        x =>
          !x.inFlight &&
          x.p.id === p.id &&
          x.state.generation === s.generation &&
          x.mission.runId === mission.runId &&
          x.mission.delivery.hash === mission.delivery.hash
      );
    const site = live(row);
    const signal = productSignal(site);
    const journey = journeySignal(site);
    let measurement = s.productOutcome;
    let history = s.productHistory ?? [];
    let policy = activePolicy(s, clock());
    let trials = recentTrials(s.productTrials, clock());
    const same = s.projectId === p.id;
    let watch = s.continuous && same ? s.productWatch : null;
    const focus = (saves, usage, report) => {
      const delivery = trialDelivery(row, measurement);
      const guardrail = delivery && guardrailFor(trials.at(-1), measurement, report, saves, usage);
      const declines = sustainedDeclines(watch, report, saves, usage, clock());
      const revisit = s.continuous && revisitTrial(measurement, delivery, policy, report, saves, usage);
      const target = productFocus(saves, usage, s.targetAt, clock(), policy, guardrail, declines, revisit);
      const decline = declines.find(sample => sample.metric === target);
      return {
        target,
        accelerate: !!decline && !decline.reserved,
        protectedTrial: !!decline || (revisit?.eligible && revisit.metric === target)
      };
    };
    const liveFocus = () => {
      const fresh = live(row, readSites());
      return focus(productSignal(fresh), journeySignal(fresh), fresh);
    };
    const unchangedSite = () => {
      const fresh = live(row, readSites());
      return (
        fresh?.status === site?.status &&
        fresh?.phase === site?.phase &&
        fresh?.confirmed === site?.confirmed &&
        fresh?.defect === site?.defect
      );
    };
    const incident = incidentFor(site);
    const awaitingLive = !!(s.awaitingLive || incident) && site?.phase !== 'resolved';
    const recoveryPhase = site?.phase ?? (incident ? 'incident' : awaitingLive ? 'verifying' : null);
    const at = stamp();
    let backlog = s.backlog;
    let assessment = s.assessment;
    let architectureBaseline = s.architectureBaseline;
    let retired = s.retired ?? [];
    let outcome, web;
    let roadmapArchive = s.roadmapArchive;
    const record = (status, detail, delay, extra = {}) =>
      save(s, {
        projectId: p.id,
        checkedAt: at,
        siteStatus: site?.status,
        productSignal: signal,
        journey,
        productOutcome: measurement ?? null,
        productHistory: history,
        productTrials: trials,
        productWatch: watch,
        productPolicy: policy,
        sitePhase: site?.phase,
        awaitingLive,
        recoveryPhase,
        backlog,
        assessment,
        retired,
        ...(architectureBaseline ? { architectureBaseline } : {}),
        ...(roadmapArchive ? { roadmapArchive } : {}),
        ...(outcome ? { outcome } : {}),
        status,
        detail,
        nextAt: clock() + delay,
        followUpId: null,
        symptom: null,
        ...extra
      });
    let goal, improvement;
    if (incident) {
      goal =
        'The production browser check repeatedly failed on this release. ' +
        ({
          javascript: 'An uncaught JavaScript error occurred during startup. ',
          empty_page: 'The signed-out entry page was empty. ',
          missing_script: 'A script required by the entry page was missing. '
        }[site.defect] ?? '') +
        (site.status === 'rolled_back' ? 'The service reverted to a proven release. ' : 'No proven fallback passed. ') +
        'Reproduce signed-out startup without a user or workspace. /api/access and /api/records return HTTP 401. Diagnose the startup or rendering regression in the current web build, fix its root cause and add focused offline regression coverage for anonymous startup. Preserve existing functionality, data formats, authentication and browser checks. Do not remove assertions or change deployment settings.';
    } else if (site && site.status !== 'healthy') {
      record(site.status, 'Site checks have not confirmed a healthy release. Waiting before making changes.', 60000);
      return;
    } else if (awaitingLive) {
      record('waiting', 'Waiting for the repaired release and two healthy production checks.', 60000);
      return;
    } else {
      checking = p.id;
      let result;
      try {
        result = await replay(app, p, controller.signal);
      } catch {
        result = 'unavailable';
      } finally {
        checking = null;
      }
      if (!current() || !unchangedSite()) return;
      if (result === 'passed' || result?.status === 'passed') {
        web = result?.web;
        backlog = planImprovements(store, mission, s, result?.measures);
        if (assessment?.key === 'feature') {
          const met =
            assessment.projectId === p.id &&
            web &&
            assessment.web &&
            assessment.web !== web &&
            mission.delivery.tests?.count > assessment.baseline;
          if (met && assessment.target) {
            measurement = {
              title: assessment.title,
              status: 'measuring',
              metric: assessment.target,
              changePp: null,
              at,
              delivery: mission.delivery.hash,
              ...(assessment.protectedTrial ? { protectedTrial: true, trialScope: releaseRef(row) } : {}),
              alternative: assessment.alternative === true,
              acceptance: assessment.acceptance,
              baseline: assessment.delivery
            };
          }
          roadmapArchive = archiveFeature(roadmapArchive, assessment.title, met ? 'verified' : 'unconfirmed', at);
          outcome = met
            ? 'Feature delivered with a changed web build, additional tests and a passing journey.'
            : 'Feature result unconfirmed. No automatic repeat.';
          assessment = null;
        } else if (assessment) {
          const met =
            assessment.projectId === p.id &&
            (assessment.key === 'architecture'
              ? mission.delivery.architecture && mission.delivery.tests?.count > assessment.baseline
              : assessment.key === 'overflow'
                ? result?.measures?.measured && result.measures.overflow === 0
                : assessment.key === 'reload'
                  ? result?.measures?.reloadVerified === true
                  : mission.delivery.tests?.count > assessment.baseline);
          if (met && assessment.key === 'architecture') {
            architectureBaseline = extractionBaseline(architectureBaseline, mission.delivery.architecture, at);
            retired = retired.filter(k => k !== 'architecture');
          }
          outcome = met ? 'Improvement target verified.' : 'Improvement target unconfirmed. No automatic repeat.';
          assessment = null;
        }
        ({ measurement, history, policy, trials } = reviewProduct({
          measurement,
          history,
          policy,
          trials,
          saves: signal,
          journey,
          site,
          delivery: trialDelivery(row, measurement),
          at
        }));
        if (s.continuous) watch = observeUsage(watch, site, signal, journey, new Date(measuredAt).toISOString());
        const { target, accelerate } = focus(signal, journey, site);
        backlog = backlog.filter(item => {
          if (
            item.kind === 'feature' &&
            item.target &&
            item.target !== target &&
            (target ||
              (item.target !== 'saveSuccess' ? journeyMetric(journey, item.target) : signal) ||
              clock() - Date.parse(item.queuedAt) >= 7 * day)
          ) {
            roadmapArchive = archiveFeature(roadmapArchive, item.title, 'retired', at);
            return false;
          }
          if ((item.targetScope && !matchesRelease(row, item.targetScope)) || pausedProposal(item, policy, trials)) {
            roadmapArchive = archiveFeature(roadmapArchive, item.title, 'retired', at);
            return false;
          }
          if (!overlapsDelivery(item, result?.hints)) return true;
          roadmapArchive = archiveFeature(roadmapArchive, item.title, 'overlap', at);
          return false;
        });
        // Keep the new release in place through the comparison window.
        // Repairs, quality corrections and explicit requests retain priority.
        const until = s.continuous && protectedUntil(measurement, trialDelivery(row, measurement), clock());
        if (until && (!backlog.length || backlog[0].kind === 'feature')) {
          record(
            'waiting',
            'Observing a change for seven days after sustained workflow decline.',
            Math.min(interval, until - clock())
          );
          return;
        }
        const opportunity = (result?.opportunities ?? [result?.architecture]).find(
          plan => plan && eligibleExtraction(architectureBaseline, plan, clock())
        );
        // Recompute the opportunity from the verified bytes each time. An
        // imported queue entry alone cannot authorise an extraction.
        if (
          s.continuous &&
          opportunity &&
          !retired.includes('architecture') &&
          !target &&
          measurement?.status !== 'measuring' &&
          !backlog.some(item => item.target)
        ) {
          const index = backlog.findIndex(b => b.kind === 'feature');
          backlog.splice(index < 0 ? backlog.length : index, 0, {
            id: s.backlog.find(b => b.key === 'architecture')?.id ?? id(),
            kind: 'quality',
            key: 'architecture',
            title: opportunity.title ?? 'Separate application concerns',
            reason: opportunity.reason,
            architecture: opportunity
          });
        }
        improvement = backlog[0];
        if (improvement?.target && !target) {
          record('waiting', 'Waiting for fresh site evidence before targeting a workflow change.', 300000);
          return;
        }
        const renewal = renewalAt(s);
        const due = renewal && (Date.parse(renewal) <= clock() || accelerate);
        // Reprioritise a partially delivered cycle when repeated conflicts
        // emerge. Never discard work or jump ahead of owner or quality tasks.
        const refocus = due && target && improvement?.kind === 'feature' && !improvement.target && backlog.length < 3;
        if (!improvement || improvement.kind === 'feature') {
          if (s.roadmap && measurement?.status === 'measuring') {
            record('waiting', 'Measuring the outcome on the new release before planning more features.', interval);
            return;
          }
          if ((refocus || (!improvement && (roadmapStatus(s, false) === 'pending' || due))) && remaining(s.roadmapAt)) {
            const worker = planningWorker(app);
            const ready = worker && (!worker.readiness || (await worker.readiness().catch(() => null))?.available);
            if (!current() || !unchangedSite()) return;
            if (!ready) {
              record('waiting', 'Waiting for subscription planning and independent review.', 300000);
              return;
            }
            if (!pool().summary.plannerRemaining) {
              record('waiting', 'Shared daily planning limit reached. Monitoring continues.', interval);
              return;
            }
            if (accelerate) {
              const fresh = liveFocus();
              if (!fresh.accelerate || fresh.target !== target) return;
              // Consume the exception to dry-cycle backoff with the daily
              // reservation, including turns interrupted by a restart.
              watch = {
                ...watch,
                samples: watch.samples.map(sample =>
                  sample.metric === target ? { ...sample, reserved: true } : sample
                )
              };
            }
            // Reserve before any asynchronous work. Crashes or cancellation
            // cannot silently grant a second planning turn.
            record('waiting', 'Planning the feature roadmap.', interval, {
              roadmapStatus: 'unavailable',
              cycleCount: (s.cycleCount ?? (s.roadmapAt ? 1 : 0)) + 1,
              dryCycles: Math.min(4, (s.dryCycles ?? 0) + 1),
              roadmapAt: at,
              roadmapUsage: null
            });
            const reserved = store.get('local_settings', s.id);
            const turn = new AbortController();
            planning = { id: s.id, controller: turn };
            let plan;
            try {
              plan = await planFeatures(app, { ...row, state: reserved }, worker, turn, at, result?.hints ?? [], {
                target,
                saveSuccess: signal,
                journey,
                lastOutcome: outcomeView(measurement),
                productTrials: trials.map(trialSummary),
                productHistory: history.map(({ metric, status, changePp, initial }) => ({
                  metric,
                  status,
                  changePp,
                  initial
                })),
                productPolicy: policy.map(({ metric, action }) => ({ metric, action }))
              });
            } catch {
              // Never publish raw diagnostics or partial proposals.
            } finally {
              planning = null;
            }
            if (
              busy(row.root, true) ||
              !unchangedSite() ||
              !families(store).some(
                x =>
                  !x.inFlight &&
                  x.p.id === p.id &&
                  x.mission.runId === mission.runId &&
                  x.mission.delivery.hash === mission.delivery.hash &&
                  x.state.generation === reserved.generation
              )
            )
              return;
            if (target && liveFocus().target !== target) {
              save(reserved, {
                roadmapUsage: plan?.tokens ?? null,
                roadmapStatus: 'complete',
                status: 'waiting',
                detail: 'Workflow evidence changed during planning. No proposals started.',
                nextAt: clock() + interval
              });
              return;
            }
            // An intervening owner request or repair can replace the source
            // before launch, even when a similar problem remains visible.
            const items = (plan?.items ?? []).map(item =>
              item.target ? { ...item, targetScope: releaseRef(row) } : item
            );
            const count = items.length;
            save(reserved, {
              backlog: count ? [...items, ...backlog].map((item, i) => ({ ...item, priority: i + 1 })) : backlog,
              dryCycles: count ? 0 : reserved.dryCycles,
              roadmapUsage: plan?.tokens ?? null,
              roadmapStatus: !plan ? 'unavailable' : count ? 'planned' : 'complete',
              status: !plan ? 'unavailable' : count ? 'waiting' : 'healthy',
              detail: !plan
                ? 'Roadmap planning was unavailable. No proposals started.'
                : count
                  ? 'Feature roadmap prioritised.'
                  : 'No additional in-scope features identified.',
              nextAt: count || backlog.length ? 0 : clock() + interval
            });
            return;
          }
        }
        if (!improvement) {
          record(
            'healthy',
            site
              ? 'Site and isolated browser checks passed.'
              : 'Isolated desktop and mobile checks passed. Live site not confirmed.',
            renewal && Date.parse(renewal) > clock() ? Math.min(interval, Date.parse(renewal) - clock()) : interval
          );
          return;
        }
        goal = improvement.architecture ? architectureGoal(improvement.architecture) : improvementGoal(improvement);
      } else {
        const failure = /^(desktop|mobile) step ([1-9][0-9]?)$/.exec(result);
        if (!failure || Number(failure[2]) > goalStepLimit) {
          record('unavailable', 'Could not verify the build or launch its browser checks. No repair started.', 900000);
          return;
        }
        if (!same || s.symptom !== result) {
          record('suspect', 'Rechecking a failed browser interaction in one minute.', 60000, { symptom: result });
          return;
        }
        goal =
          'The delivered browser journey failed twice at ' +
          result +
          '. Reproduce the failing interaction, correct its cause and add a focused regression test. Preserve the existing assertions, features, access controls and storage format.';
      }
    }
    if (!improvement && (incident ? s.incidentAttempt : s.attempt) === mission.runId) {
      record(
        'blocked',
        'A repair was already attempted for this release. Continuing checks without repeating it.',
        interval
      );
      return;
    }
    const budgetStart = incident ? s.incidentAt : s.startedAt;
    if (!remaining(budgetStart)) {
      record(
        incident ? site.status : 'waiting',
        incident
          ? 'Site regression detected. Daily incident repair limit reached.'
          : 'Daily build limit reached. Monitoring continues.',
        Math.min(interval, Date.parse(budgetStart) + day - clock() || interval)
      );
      return;
    }
    if (!current()) return;
    const { workers, maxTokens, status } = pool().allocation(row, incident);
    if (status !== 'eligible') {
      record(
        'waiting',
        incident
          ? 'Shared incident reserve committed. Monitoring continues.'
          : 'Shared daily build limit reached. Monitoring continues.',
        interval
      );
      return;
    }
    let reserved = false;
    try {
      await launch(
        app,
        {
          workspace: 'personal',
          previousProjectId: p.id,
          product: 'self-hosted',
          name:
            (p.name || 'App').replace(/(?: · (?:Repair|Improvement))+$/, '').slice(0, 51) +
            (improvement ? ' · Improvement' : ' · Repair'),
          goal,
          ...(improvement?.kind === 'feature' ? { [roadmapRequest]: true } : {}),
          ...(improvement?.architecture ? { [architectureRequest]: improvement.architecture } : {}),
          [familyRequest]: row.root,
          [portfolioRequest]: workers,
          maxTokens,
          maxMinutes: 20
        },
        projectId => {
          if (!current()) throw fail('Maintenance conditions changed.', 409);
          if (!unchangedSite()) throw fail('Release changed.', 409);
          const grant = pool().allocation(row, incident);
          if (grant.status !== 'eligible' || grant.maxTokens < maxTokens || grant.workers < workers)
            throw fail('Portfolio capacity changed.', 409);
          const verifiedFocus = improvement?.target && liveFocus();
          if (improvement?.target && verifiedFocus.target !== improvement.target)
            throw fail('Product evidence changed.', 409);
          // Reserve before creating the project. Restart or failed launch must
          // never silently spend the same allowance a second time.
          record(
            'repairing',
            improvement?.architecture
              ? 'Separating application concerns.'
              : improvement
                ? 'Improvement started.'
                : 'Verified follow-up required after a regression.',
            60000,
            {
              followUpId: projectId,
              grant: { workers, maxTokens },
              ...(incident
                ? { incidentAt: stamp(), incidentAttempt: mission.runId }
                : { startedAt: stamp(), buildTokens: maxTokens }),
              ...(improvement ? { backlog: backlog.slice(1) } : incident ? {} : { attempt: mission.runId }),
              ...(improvement?.kind === 'feature'
                ? {
                    ...(improvement.target ? { targetAt: stamp() } : {}),
                    roadmapArchive: archiveFeature(roadmapArchive, improvement.title, 'started', stamp()),
                    assessment: {
                      key: 'feature',
                      ...(improvement.target
                        ? {
                            target: improvement.target,
                            ...(verifiedFocus.protectedTrial ? { protectedTrial: true } : {}),
                            acceptance: improvement.acceptance,
                            delivery: mission.delivery.hash,
                            alternative: policy.some(p => p.metric === improvement.target && p.action === 'rethink')
                          }
                        : {}),
                      projectId,
                      baseline: mission.delivery.tests?.count,
                      web,
                      title: improvement.title
                    }
                  }
                : {}),
              ...(improvement?.key
                ? {
                    retired: [...retired, improvement.key],
                    assessment: { key: improvement.key, projectId, baseline: mission.delivery.tests?.count }
                  }
                : {})
            }
          );
          reserved = true;
        }
      );
    } catch {
      if (reserved && !busy()) {
        const failed = families(store).find(x => x.p.id === p.id && !x.inFlight);
        if (failed?.state && failed.state.generation === (s.generation ?? 0) + 1)
          save(failed.state, {
            status: 'blocked',
            detail: 'The follow-up could not start. Its daily reservation was retained.'
          });
      }
      if (!reserved && current())
        record(
          incident ? site.status : 'waiting',
          'Waiting for an idle coordinator, verified source and subscription worker.',
          300000
        );
    }
  }
  function tick() {
    if (!pending)
      pending = check()
        .catch(() => undefined)
        .finally(() => {
          pending = null;
        });
    return pending;
  }
  return {
    configure,
    snapshot,
    portfolio: () => pool().summary,
    tick,
    start() {
      timer ??= setInterval(tick, 30000).unref();
    },
    async close() {
      clearInterval(timer);
      controller.abort();
      planning?.controller.abort();
      await pending;
    }
  };
}

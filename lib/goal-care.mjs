import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail } from './store.mjs';
import { priorBuild, startGoal } from './goal-delivery.mjs';
import { goalSnapshot } from './preview.mjs';
import { goalBrowserProfile } from './goal-browser.mjs';
import { browserCheck } from './verification.mjs';
import { copyTrackedSnapshot } from './ticket-workspace.mjs';
import { guestRoot } from './guest.mjs';
import { recoveryReports } from './guest-sites.mjs';

const day = 86400000;
const interval = 6 * 3600000;
const key = id => 'goal-care:' + id;
const eligible = p =>
  p?.workspace === 'personal' &&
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
    const state = settings.get(key(root.id));
    let p = root;
    for (;;) {
      const mission = settings.get('autopilot:' + p.id);
      if (mission?.status !== 'finished' || mission.projectId !== p.id || !mission.delivery?.hash || !mission.runId)
        break;
      const next = (children.get(p.id) ?? []).filter(child => {
        const childMission = settings.get('autopilot:' + child.id);
        return !child.goalError && (!childMission || ['finished', 'running'].includes(childMission.status));
      });
      if (next.length > 1 || (next.length && next[0].initialTree !== mission.delivery.hash)) break;
      if (!next.length || settings.get('autopilot:' + next[0].id)?.status !== 'finished') {
        rows.push({
          root: root.id,
          p,
          mission,
          inFlight: next[0]?.id,
          state: state ?? { id: key(root.id), enabled: false }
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
      return 'passed';
    const failed = result.checks.find(c => !c.passed);
    if (failed && ['desktop', 'mobile'].includes(failed.viewport)) {
      const index = result.checks.filter(c => c.viewport === failed.viewport).indexOf(failed);
      if (index >= 0 && index < 40) return failed.viewport + ' step ' + (index + 1);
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
    readSites = () => (app.dataDir === guestRoot + '/data' ? recoveryReports() : new Map())
  } = {}
) {
  const { store } = app;
  let timer, pending, checking;
  const controller = new AbortController();
  const stamp = () => new Date(clock()).toISOString();
  const busy = () =>
    controller.signal.aborted ||
    app.closing ||
    app.maintenance ||
    app.writesInFlight ||
    app.hasActive() ||
    app.queue.preferences().paused ||
    store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running');
  const remaining = s => (!s.startedAt || clock() - Date.parse(s.startedAt) >= day ? 1 : 0);
  // The event trail follows the family across verified updates. Keep only
  // host-selected labels and times, never raw errors, credentials or user goals.
  const save = (s, changes) => {
    const history = s.history ?? [];
    const events = [];
    const log = detail => events.push({ at: stamp(), detail });
    if (changes.enabled === false) log('Maintenance paused.');
    else if (changes.enabled && !s.enabled) log('Maintenance enabled.');
    if (changes.brief) log('Improvement queued.');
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
  function configure({ projectId, enabled, brief }) {
    if (
      typeof enabled !== 'boolean' ||
      (brief !== undefined && (!enabled || typeof brief !== 'string' || !brief.trim() || brief.length > 1000))
    )
      throw fail('Choose maintenance and a short improvement brief.');
    const row = families(store).find(x => x.p.id === projectId);
    if (!row) throw fail('Choose the latest finished Personal self-hosted build.', 409);
    const s = row.state;
    if (brief && (s.brief || row.inFlight)) throw fail('An improvement is already queued.', 409);
    save(s, { enabled, ...(brief ? { brief: brief.trim(), briefFor: projectId } : {}), nextAt: 0 });
    return { enabled };
  }
  function snapshot() {
    const output = {};
    for (const { p, state: s, inFlight } of families(store)) {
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
      output[p.id] = {
        enabled: s.enabled,
        status,
        remaining: remaining(s),
        briefPending: !!s.brief,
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
    const sites = readSites();
    const live = r => {
      const site = sites.get(r.root);
      if (site?.id === r.p.id && site.runId === r.mission.runId && site.hash === r.mission.delivery.hash) return site;
    };
    const due = r =>
      r.state.projectId !== r.p.id || !(r.state.nextAt > clock()) || r.state.siteStatus !== live(r)?.status;
    const row = rows.filter(due).sort((a, b) => (a.state.nextAt ?? 0) - (b.state.nextAt ?? 0))[0];
    if (!row) return;
    const { p, state: s, mission } = row;
    const current = () =>
      !busy() &&
      families(store).some(
        x =>
          !x.inFlight &&
          x.p.id === p.id &&
          x.state.generation === s.generation &&
          x.mission.runId === mission.runId &&
          x.mission.delivery.hash === mission.delivery.hash
      );
    const site = live(row);
    const same = s.projectId === p.id;
    const at = stamp();
    const record = (status, detail, delay, extra = {}) =>
      save(s, {
        projectId: p.id,
        checkedAt: at,
        siteStatus: site?.status,
        status,
        detail,
        nextAt: clock() + delay,
        followUpId: null,
        symptom: null,
        ...extra
      });
    if (s.brief && s.briefFor !== p.id) {
      record('blocked', 'A new version superseded the queued improvement.', interval, { brief: null, briefFor: null });
      return;
    }
    let goal;
    const incident = site?.status === 'rolled_back' || (site?.status === 'blocked' && site.confirmed);
    if (incident) {
      goal =
        'The production browser check repeatedly failed on this release. ' +
        ({
          javascript: 'An uncaught JavaScript error occurred during startup. ',
          empty_page: 'The signed-out entry page was empty. ',
          missing_script: 'A script required by the entry page was missing. '
        }[site.defect] ?? '') +
        (site.status === 'rolled_back' ? 'The service reverted to a proven release. ' : 'No proven fallback passed. ') +
        'Diagnose the startup or rendering regression in the current web build, fix its root cause and add focused regression coverage. Preserve existing functionality, data formats, authentication and browser checks. Do not change deployment settings.';
    } else if (site && site.status !== 'healthy') {
      record(site.status, 'Site checks have not confirmed a healthy release. Waiting before making changes.', 60000);
      return;
    } else if (s.brief) {
      goal = s.brief;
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
      if (!current()) return;
      if (result === 'passed') {
        record(
          'healthy',
          site
            ? 'Site and isolated browser checks passed.'
            : 'Isolated desktop and mobile checks passed. Live site not confirmed.',
          interval
        );
        return;
      }
      if (!/^(desktop|mobile) step ([1-9]|[1-3][0-9]|40)$/.test(result)) {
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
    const improvement = !!s.brief && !incident;
    if (!improvement && s.attempt === mission.runId) {
      record(
        'blocked',
        'A repair was already attempted for this release. Continuing checks without repeating it.',
        interval
      );
      return;
    }
    if (!remaining(s)) {
      record(
        incident ? site.status : 'waiting',
        incident
          ? 'Site regression detected. Daily build limit reached.'
          : 'Daily build limit reached. Monitoring continues.',
        900000
      );
      return;
    }
    if (!current()) return;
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
          maxTokens: 2000000,
          maxMinutes: 20
        },
        projectId => {
          if (!current()) throw fail('Maintenance conditions changed.', 409);
          if (incident) {
            const latest = readSites().get(row.root);
            if (
              latest?.status !== site.status ||
              latest.id !== p.id ||
              latest.runId !== mission.runId ||
              latest.hash !== mission.delivery.hash ||
              latest.confirmed !== site.confirmed
            )
              throw fail('Release changed.', 409);
          }
          // Reserve before creating the project. Restart or failed launch must
          // never silently spend the same allowance a second time.
          record(
            'repairing',
            improvement ? 'Improvement started.' : 'Verified follow-up required after a regression.',
            60000,
            {
              followUpId: projectId,
              startedAt: stamp(),
              ...(improvement ? { brief: null, briefFor: null } : { attempt: mission.runId })
            }
          );
          reserved = true;
        }
      );
    } catch {
      if (reserved && !busy()) {
        const failed = families(store).find(x => x.p.id === p.id && !x.inFlight);
        if (failed?.state.startedAt && failed.state.generation === (s.generation ?? 0) + 1)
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
    tick,
    start() {
      timer ??= setInterval(tick, 30000).unref();
    },
    async close() {
      clearInterval(timer);
      controller.abort();
      await pending;
    }
  };
}

import { inspectRelease, productionRelease } from './goal-release.mjs';

const interval = 5 * 60000;
const alertAfter = 3;
const checked = cloud => Date.parse(cloud.health?.checkedAt ?? cloud.checkedAt) || 0;

// Stagger sites, including after a long sleep or a restart. A check can
// never hold the queue lock or change a remote deployment.
export function createGoalHealth(app, { inspect = inspectRelease, clock = Date.now } = {}) {
  let timer, pending;
  const controller = new AbortController();
  const busy = () => controller.signal.aborted || app.closing || app.maintenance || app.writesInFlight;
  const projects = () =>
    app.store.all('projects').filter(p => p.goalPersistent && !p.goalSelfHosted && !p.deletedAt && !p.restoredAt);
  const publishing = list => list.some(p => app.autopilot.status(p.id)?.cloud?.status === 'publishing');
  async function check() {
    if (busy()) return;
    const all = projects();
    if (publishing(all)) return;
    const due = [];
    for (const project of all) {
      try {
        const row = productionRelease(app, project.id);
        if (row.cloud.protocol === 2 && checked(row.cloud) + interval <= clock()) due.push(row);
      } catch {
        // Only a complete, verified release with current credentials qualifies.
      }
    }
    const release = due.sort((a, b) => checked(a.cloud) - checked(b.cloud))[0];
    if (!release) return;
    const { project, cloud } = release;
    let failures = 0;
    let minimumRevision = cloud.minimumRevision ?? 0;
    let minimumRecords = cloud.minimumRecords ?? 0;
    try {
      const current = await inspect(app, release, AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]));
      if (
        !Number.isSafeInteger(current.minimumRevision) ||
        current.minimumRevision < minimumRevision ||
        !Number.isSafeInteger(current.minimumRecords) ||
        current.minimumRecords < minimumRecords
      )
        throw Error();
      ({ minimumRevision, minimumRecords } = current);
    } catch {
      failures = (cloud.health?.failures ?? 0) + 1;
    }
    if (busy() || publishing(projects())) return;
    const saved = productionRelease(app, project.id);
    if (JSON.stringify(saved.cloud) !== JSON.stringify(cloud)) return;
    const checkedAt = new Date(clock()).toISOString();
    const status = failures >= alertAfter ? 'unavailable' : failures ? 'degraded' : 'healthy';
    const health = { checkedAt, status, failures };
    app.store.put('local_settings', {
      ...saved.mission,
      cloud: { ...cloud, minimumRevision, minimumRecords, health },
      updatedAt: checkedAt
    });
    if (failures === alertAfter || (!failures && cloud.health?.status === 'unavailable'))
      app.notifyUpdate({
        key: 'hosted:' + cloud.versionId + ':' + checkedAt,
        workspace: 'personal',
        kind: failures ? 'attention' : 'complete',
        title: failures ? 'Hosted checks failed three times' : 'Hosted checks recovered',
        message:
          project.name +
          (failures
            ? ' · Check connectivity, Spacefast sign-in and the current release.'
            : ' · Site and SQL storage verified.')
      });
    return health;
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
    tick,
    start() {
      if (!timer) timer = setInterval(tick, 30000).unref();
    },
    async close() {
      clearInterval(timer);
      controller.abort();
      await pending;
    }
  };
}

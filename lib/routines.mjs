import { currentDecisions, delivery, needsReview } from '../public/delivery.js';
import { choice, fail, id, now } from './store.mjs';

export function nextDue(cadence, hour, from) {
  const next = new Date(from);
  next.setHours(hour, 0, 0, 0);
  if (next.getTime() <= Date.parse(from)) next.setDate(next.getDate() + 1);
  if (cadence === 'weekly') next.setDate(next.getDate() + ((8 - next.getDay()) % 7));
  return next.toISOString();
}

// No free-form commands, provider calls, grants or autonomous ticket creation.
export function createRoutines(app) {
  const { store } = app;
  const list = () => store.all('local_settings').filter(s => s.id.startsWith('routine:'));
  let timer;
  function schedule() {
    clearTimeout(timer);
    if (app.closing) return;
    const due = list()
      .filter(s => s.enabled)
      .map(s => Date.parse(s.nextAt));
    if (!due.length) return;
    timer = setTimeout(
      () => {
        try {
          if (!app.maintenance && !app.writesInFlight && !app.closing) tick(now());
        } catch (error) {
          console.error('Scheduled briefing failed', error.message);
        } finally {
          schedule();
        }
      },
      Math.max(5000, Math.min(...due) - Date.now())
    );
    timer.unref();
  }
  function tick(at) {
    const due = list().filter(s => s.enabled && s.nextAt <= at);
    for (const routine of due) {
      let project;
      try {
        project = store.get('projects', routine.projectId);
      } catch {
        /* Deleted project. */
      }
      if (!project || project.workspace !== routine.workspace) {
        store.put('local_settings', { ...routine, enabled: false });
        continue;
      }
      const { progress, events, decisions, reviews } = delivery(
        app.snapshot(),
        project.workspace,
        routine.lastAt ?? routine.createdAt,
        project.id
      );
      const p = progress[0];
      if (!p) continue;
      const aged = currentDecisions(project).filter(r => needsReview(r, Date.parse(at))).length;
      const title = { brief: 'Delivery briefing', blockers: 'Blocker check', knowledge: 'Knowledge review' }[
        routine.kind
      ];
      const message =
        routine.kind === 'knowledge'
          ? `${aged} current decisions at least 90 days old.`
          : routine.kind === 'blockers'
            ? `${p.blocked.length} blocked on Peyton · ${p.waiting} waiting on tickets · ${decisions.length} decisions. ${decisions[0]?.step.next ?? p.blocked[0]?.step.next ?? ''}`
            : `${p.accepted}/${p.total} tickets accepted · ${reviews.length} in review · ${decisions.length} decisions · ${events.length} new milestones.`;
      const report = { at, message };
      store.atomic(() => {
        store.put('local_settings', {
          ...routine,
          lastAt: at,
          nextAt: nextDue(routine.cadence, routine.hour, at),
          history: [report, ...routine.history].slice(0, 20)
        });
        app.notifyUpdate({
          key: routine.id + ':' + routine.nextAt,
          workspace: project.workspace,
          projectId: project.id,
          kind: 'complete',
          title: project.name + ' · ' + title,
          message
        });
      });
    }
  }
  function save(projectId, body) {
    const project = store.get('projects', projectId);
    const kind = choice(body.kind, ['brief', 'blockers', 'knowledge'], 'routine');
    const previous = list().find(s => s.projectId === projectId && s.kind === kind);
    const cadence = choice(body.cadence, ['daily', 'weekly'], 'frequency');
    if (!Number.isInteger(body.hour) || body.hour < 0 || body.hour > 23 || typeof body.enabled !== 'boolean')
      throw fail('Choose an hour and whether to run.');
    const at = now();
    const row = store.put('local_settings', {
      id: 'routine:' + id(),
      createdAt: at,
      history: [],
      ...previous,
      workspace: project.workspace,
      projectId,
      kind,
      cadence,
      hour: body.hour,
      enabled: body.enabled,
      nextAt: nextDue(cadence, body.hour, at)
    });
    schedule();
    return row;
  }
  return { save, tick, schedule, close: () => clearTimeout(timer) };
}

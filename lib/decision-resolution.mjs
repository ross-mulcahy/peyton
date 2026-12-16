import { createHash } from 'node:crypto';
import { decisionGroups, applySavedPreferences } from './decision-groups.mjs';
import { matchingClips } from './desktop-recordings.mjs';
import { missionReadiness, selectionScope } from './mission-readiness.mjs';
import { fail, id, now } from './store.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = () => fail('Select current paused L4 decisions or recording holds and refresh the plan.', 409);

// A decision pass has no worker budget, build, approval or queue authority.
// Store it separately so it cannot overwrite a checked build or arm a resume.
export function resolveSelected(app, projectId, limits, reviewed) {
  const { store, queue } = app;
  return store.atomic(() => {
    const project = store.get('projects', projectId);
    const selected = selectionScope(app, project, limits);
    const settings = store.all('local_settings');
    if (
      project.autonomy !== 'L4' ||
      !selected ||
      selected.size > 20 ||
      project.isolation !== 'ticket' ||
      app.hasActive() ||
      app.maintenance ||
      app.closing ||
      queue.preferences().paused ||
      settings.some(s => s.id.startsWith('autopilot:') && s.status === 'running')
    )
      throw invalid();
    const rows = missionReadiness(app, project, selected).rows;
    const targets = [...selected].sort().map(ticketId => {
      const row = rows.find(r => r.ticketId === ticketId);
      const ticket = store.get('tickets', ticketId),
        job = queue.current(ticketId);
      if (
        !row ||
        !(row.ownerOnly || row.preflightOnly) ||
        row.replan?.key ||
        ticket.deletedAt ||
        ticket.projectId !== projectId ||
        ticket.workspace !== project.workspace ||
        ticket.status === 'done' ||
        ticket.liveConfirmation ||
        ticket.appConnector ||
        ticket.loopGuard ||
        job?.status !== 'paused' ||
        job.manualPause ||
        job.pauseRequested ||
        job.accessMode !== 'inherit' ||
        job.mode !== 'continue' ||
        job.appConnectorOnly
      )
        throw invalid();
      const clips = matchingClips(ticket, settings);
      const checked = reviewed.get(ticketId) ?? [];
      if ((row.preflightOnly && !clips.length) || JSON.stringify(checked) !== JSON.stringify(clips.map(c => c.id)))
        throw invalid();
      return { ticket, job, clips, ownerOnly: row.ownerOnly };
    });
    const peers = store.all('tickets');
    const groups = decisionGroups(project, peers, settings);
    const key = 'decision-pass:' + projectId;
    const prior = settings.find(s => s.id === key);
    const basis = () =>
      hash([
        projectId,
        project.workspace,
        project.decisions,
        project.testProfile,
        project.folderAccess,
        targets.map(({ ticket, job, clips }) => [ticket, job, clips]),
        decisionGroups(project, store.all('tickets'), settings)
          .filter(g => g.targets.some(t => selected.has(t.ticketId)))
          .map(({ version, ...g }) => g)
      ]);
    const start = basis();
    if (prior?.basis === start) return { ...prior, unchanged: true };
    const outcomes = [];
    for (const { ticket, ownerOnly, clips } of targets) {
      const answered = ownerOnly ? applySavedPreferences(ticket, groups) : [];
      const remaining = ticket.questions
        .filter(q => !q.answer)
        .map(q => {
          const group = groups.find(g => g.targets.some(t => t.ticketId === ticket.id && t.questionId === q.id));
          const reason = group?.conflict
            ? 'conflict'
            : group?.sensitive
              ? 'owner'
              : group?.key
                ? 'preference'
                : 'choice';
          return { questionId: q.id, reason };
        });
      if (answered.length) {
        // Keep the normal answer history. A local pass never starts a provider
        // when the final answer makes a ticket eligible for assessment.
        if (!remaining.length) {
          const review = ticket.decisionReviews.at(-1);
          review.status = 'awaiting_provider';
          review.error = 'Saved preferences answered the remaining questions. Choose a worker to assess the answers.';
        }
        store.put('tickets', ticket);
      }
      const next = remaining.length
        ? 'owner'
        : answered.length
          ? 'assessment'
          : clips.length
            ? 'recordings'
            : 'technical';
      outcomes.push({
        ticketId: ticket.id,
        revision: ticket.revision,
        updatedAt: ticket.updatedAt,
        answered,
        remaining,
        next,
        recordings: clips.map(({ id, build, sha256 }) => ({ id, build, sha256 }))
      });
    }
    const resolved = outcomes.reduce((n, t) => n + t.answered.length, 0);
    const open = outcomes.reduce((n, t) => n + t.remaining.length, 0);
    const assessments = outcomes.filter(t => t.next === 'assessment').length;
    const recordingReviews = outcomes.filter(t => t.next === 'recordings').length;
    const result = {
      id: key,
      projectId,
      level: 'L4',
      runId: id(),
      at: now(),
      basis: basis(),
      ticketIds: [...selected].sort(),
      outcomes,
      before: open + resolved,
      resolved,
      open,
      assessments,
      recordingReviews
    };
    store.put('local_settings', result);
    return result;
  });
}

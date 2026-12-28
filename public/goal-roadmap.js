import { html } from './html.js';

const labels = { ready: 'Ready', waiting: 'Waiting', held: 'Held', running: 'Running', verified: 'Verified' };
const splitReasons = {
  large: 'Large change',
  roadmap: 'Roadmap feature',
  recovery: 'Regression check after repeated failures'
};
const recoveryStages = {
  repair: 'Repair planned',
  checks: 'Rechecking the repair',
  review: 'Independent review',
  verified: 'Repair verified',
  held: 'Repair held',
  superseded: 'Replanned again'
};

export function goalRoadmapView(mission, byId, runs) {
  if (!mission?.roadmap || !mission.progress) return null;
  const { counts, rows, criticalPath, milestones } = mission.progress;
  const steps = new Map(rows.map((row, i) => [row.id, { ...row, number: '#' + (i + 1) }]));
  const number = id => steps.get(id).number;
  const complete = milestones.filter(m => m.verified === m.total).length;
  const lead = steps.get(criticalPath[0]);
  const replans = mission.progress.replans ?? [];
  const splits = (mission.restructures ?? []).filter(
    ({ prepId, integrationId }) => steps.has(prepId) && steps.has(integrationId)
  );
  const summary = html`<p class="hint">${complete} of ${milestones.length} ${milestones.length === 1 ? 'milestone' : 'milestones'} verified${lead && html` · ${counts.running} running · ${counts.ready} ready · ${counts.waiting} waiting · ${counts.held} held`}</p>
    ${lead && html`<p class="hint">Critical path · ${criticalPath.length} ${criticalPath.length === 1 ? 'ticket' : 'tickets'} · ${labels[lead.status]} · ${lead.number} ${byId.get(lead.id)?.title}</p>`}
    ${splits.length > 0 && html`<p class="hint">Peyton split ${splits.length} planned ${splits.length === 1 ? 'ticket' : 'tickets'} into preparation and integration work.</p>`}
    ${replans.length > 0 && html`<p class="hint">${replans.length} automatic ${replans.length === 1 ? 'replan' : 'replans'} · ${replans.filter(r => r.stage === 'verified').length} verified</p>`}
    ${mission.progress.contained && html`<p class="hint">New tickets wait while Peyton repairs repeated failures.</p>`}`;
  function replan({ id, trigger, stage, runId, split, checkpoint, replay }) {
    const source = trigger === 'review' ? 'Review requested changes' : 'Checks failed';
    const run = runs?.get(runId);
    const linked = run?.ticketId === id && run?.projectId === mission.projectId;
    const tasks = split
      ? 'Split repair · ' +
        split[0].join(', ') +
        (checkpoint ? ' checked, then ' : ' → checks → ') +
        split[1].join(', ')
      : replay
        ? replay.first
          ? stage === 'verified' || stage === 'review'
            ? 'Two clean browser replays'
            : stage === 'superseded'
              ? 'Browser confirmation failed'
              : 'First browser replay passed'
          : 'Replay browser checks before editing'
        : '';
    return html`<li>${number(id)} ${byId.get(id)?.title} · ${linked ? html`<button type="button" class="text-button" data-action="run" data-id="${runId}">${source}</button>` : source} · ${recoveryStages[stage]}${tasks && html`<br>${tasks}`}</li>`;
  }
  function item(id) {
    const { status, waitingFor, reason } = steps.get(id);
    return html`${number(id)} ${byId.get(id)?.title} · ${labels[status]}${waitingFor.length > 0 && html` · Needs ${waitingFor.map(number).join(', ')}`}${reason && html` · ${reason}`}`;
  }
  const details = html`${lead && html`<p><strong>Critical path</strong> · ${criticalPath.map(number).join(' → ')}</p>`}
    ${
      splits.length > 0 &&
      html`<h4>Ticket changes</h4>
      <p class="hint">Integration keeps the original acceptance criteria.</p>
      <ul>${splits.map(
        ({
          original,
          reason,
          prepId,
          integrationId
        }) => html`<li>Original ticket ${original} · ${splitReasons[reason] ?? 'Split work'}
        <ol><li>Preparation · ${item(prepId)}</li><li>Integration · ${item(integrationId)}</li></ol></li>`
      )}</ul>`
    }
    ${replans.length > 0 && html`<h4>Plan changes</h4><ol>${replans.map(replan)}</ol>`}
    ${mission.roadmap.milestones.map(({ checkpoint, epics }, index) => {
      const progress = milestones[index];
      return html`<h4>Milestone ${index + 1} · ${progress.verified} of ${progress.total} verified</h4>
        <ul>${epics.map((ids, i) => {
          const list = ids.map(id => html`<li>${item(id)}</li>`);
          if (epics.length === 1) return list;
          return html`<li>Branch ${i + 1}${ids.length === 1 ? html` · ${item(ids[0])}` : html`<ul>${list}</ul>`}</li>`;
        })}
        <li><strong>${item(checkpoint)}</strong></li></ul>`;
    })}`;
  return { summary, details };
}

import { html } from './html.js';

const labels = { ready: 'Ready', waiting: 'Waiting', held: 'Held', running: 'Running', verified: 'Verified' };

export function goalRoadmapView(mission, byId) {
  if (!mission?.roadmap || !mission.progress) return null;
  const { counts, rows, criticalPath, milestones } = mission.progress;
  const steps = new Map(rows.map((row, i) => [row.id, { ...row, number: '#' + (i + 1) }]));
  const number = id => steps.get(id).number;
  const complete = milestones.filter(m => m.verified === m.total).length;
  const lead = steps.get(criticalPath[0]);
  const summary = html`<p class="hint">${complete} of ${milestones.length} ${milestones.length === 1 ? 'milestone' : 'milestones'} verified${lead && html` · ${counts.running} running · ${counts.ready} ready · ${counts.waiting} waiting · ${counts.held} held`}</p>
    ${lead && html`<p class="hint">Longest remaining path · ${criticalPath.length} ${criticalPath.length === 1 ? 'ticket' : 'tickets'} · ${labels[lead.status]} · ${lead.number} ${byId.get(lead.id)?.title}</p>`}`;
  function item(id) {
    const { status, waitingFor, reason } = steps.get(id);
    return html`${number(id)} ${byId.get(id)?.title} · ${labels[status]}${waitingFor.length > 0 && html` · Needs ${waitingFor.map(number).join(', ')}`}${reason && html` · ${reason}`}`;
  }
  const details = html`${lead && html`<p><strong>Critical path</strong> · ${criticalPath.map(number).join(' → ')}</p>`}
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

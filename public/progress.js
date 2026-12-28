import { providerName, providerDisplay } from './provider-display.js';
import { html } from './html.js';
import { runProgress, activityLabel } from './run-status.js';

const escape = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
  );
function detail(event) {
  if (!event) return '';
  let text = event.text ?? '';
  if (event.type === 'agent_message') {
    try {
      text = JSON.parse(text).summary ?? text;
    } catch {
      /* Public plain-text update. */
    }
  }
  return String(text).slice(0, 900);
}

export function progressContent(run, ticket, { now = Date.now(), disconnected = false } = {}) {
  const progress = runProgress(run, now, ticket);
  const active = run.status === 'running';
  const provider = providerDisplay(run.provider);
  const singleResponse = provider.textOnly || (provider.toolLoop && !run.allowEdits);
  const currentLabel = progress.issue
    ? progress.issue.text
    : progress.current
      ? activityLabel(progress.current)
      : 'Starting worker';
  return `<div class="progress-state"><span class="badge neutral">${escape(disconnected && active ? 'Connection to Peyton lost' : progress.status)}</span></div>
    <p class="progress-worker">${escape(run.phaseName)} · ${providerName(run.provider)}${run.model ? ` · ${escape(run.model)}` : ''}${run.provider === 'codex' ? ` · ${escape(run.effort)} effort` : ''}</p>
    ${
      run.context?.documentation?.length
        ? `<details><summary>Context7 documentation · ${run.context.documentation.length} cached excerpt(s)</summary><p class="hint">Reused locally; no Context7 request during this run. Documentation is evidence, not proof that the project works.</p>${run.context.documentation
            .map(
              d =>
                `<p><strong>${escape(d.request.library)}</strong> · ${escape(d.request.query)}<br>Fetched ${escape(d.fetchedAt)} · expires ${escape(d.expiresAt)} · served version ${escape(d.version.served || 'unspecified')} (${escape(d.version.status)})<br>Evidence SHA-256: ${escape(d.sha256)}</p>${d.snippets
                  .filter(s => s.source)
                  .map(
                    s =>
                      `<a href="${escape(s.source)}" target="_blank" rel="noopener noreferrer">${escape(s.title || 'Documentation source')}</a>`
                  )
                  .join(' ')}`
            )
            .join('')}</details>`
        : ''
    }
    <div class="progress-times"><span>Elapsed <strong data-progress-elapsed>${escape(progress.elapsed)}</strong></span><span>Last worker update <strong data-progress-age>${escape(progress.lastActivity)}</strong></span></div>
    ${disconnected && active ? '<p class="notice">Unable to reach Peyton. Displaying saved activity; reconnecting automatically. The worker may still be running.</p>' : ''}
    ${active && progress.quiet ? '<p class="notice">No worker activity reported for over a minute. This does not confirm the task is stuck. You can keep waiting or cancel.</p>' : ''}
    ${active && singleResponse ? html`<p class="hint">Waiting for ${providerName(run.provider)}’s response. This request does not provide intermediate steps.</p>` : ''}
    ${active ? `<p class="progress-current"><strong>${escape(currentLabel)}</strong></p>${!progress.issue && progress.current ? `<p class="progress-detail">${escape(detail(progress.current))}</p>` : ''}` : `<p class="progress-detail">${escape(progress.resolvedEvidence || run.error || run.result?.summary || 'This attempt has ended.')}</p>`}
    ${
      ticket
        ? `<ol class="progress-phases" role="list">${ticket.phases
            .map(phase => {
              const current = active && run.phaseId === phase.id;
              return `<li${current ? ' aria-current="step"' : ''}><strong>${escape(phase.name)}</strong><span>${phase.status === 'completed' ? 'Complete' : current ? 'In progress' : 'Pending'}</span></li>`;
            })
            .join('')}</ol>`
        : ''
    }
    ${progress.plan.length ? `<h3>Worker’s reported steps</h3><ol class="progress-steps">${progress.plan.map(step => `<li><span class="badge neutral">${step.completed ? 'Complete' : 'Pending'}</span> ${escape(step.text)}</li>`).join('')}</ol>${active && progress.nextStep ? `<p class="hint">Next unfinished step: ${escape(progress.nextStep)}</p>` : ''}` : active && run.provider === 'codex' ? '<p class="hint">No step list reported yet. Activity appears below as the worker reports it.</p>' : ''}
    ${progress.timeline.length ? `<h3>Recent activity</h3><ol class="progress-activity">${progress.timeline.map(event => `<li><div><strong>${escape(activityLabel(event))}</strong> <time datetime="${escape(event.at)}">${escape(new Date(event.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }))}</time></div><p>${escape(detail(event))}${event.exitCode != null ? ` · Exit ${escape(event.exitCode)}` : ''}</p></li>`).join('')}</ol>` : '<p class="hint">Waiting for the first worker update.</p>'}`;
}

export function progressPanel(run, ticket) {
  if (!run) return '';
  return `<section class="live-progress" data-run-progress="${escape(run.id)}"><div class="progress-heading"><h2>Live progress</h2><div class="actions"><button class="button" data-action="run" data-id="${escape(run.id)}">View full run</button><button class="button danger" data-action="cancel-run" data-id="${escape(run.id)}" data-progress-cancel ${run.status === 'running' ? '' : 'hidden'}>Cancel run</button></div></div><div data-progress-content>${progressContent(run, ticket)}</div><p class="hint">Updates automatically. You can close this ticket and return later.</p></section>`;
}

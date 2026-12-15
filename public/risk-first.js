import { html } from './html.js';

export function riskFirstField(ticket, prefix = 'ticket', locked = false, name = 'riskFirst') {
  return html`<details${ticket?.riskFirst ? ' open' : ''}>
    <summary>Check a risky assumption first</summary>
    <div class="field"><label for="${prefix}-risk">Riskiest assumption and how to test it (optional)</label><textarea id="${prefix}-risk" name="${name}" maxlength="1000" rows="2" ${locked ? 'readonly' : ''} aria-describedby="${prefix}-risk-help">${ticket?.riskFirst ?? ''}</textarea><p id="${prefix}-risk-help" class="hint">Name the capability or assumption that could invalidate the approach, and a small probe. Peyton asks the worker to check it before implementation, within five minutes and existing permissions. A failed or unavailable probe leaves the phase pending. A started ticket needs a revision to change this.</p></div>
  </details>`;
}
export function mountRiskFirst(form, ticket, prefix = 'ticket', name = 'riskFirst') {
  if (!form) return;
  const slot = document.createElement('div');
  slot.innerHTML = String(riskFirstField(ticket, prefix, Boolean(ticket?.baseline), name));
  const footer = form.querySelector('.form-footer');
  if (footer) footer.before(slot);
  else form.append(slot);
}

export function riskProbeMarkup(run) {
  const probe = run.riskProbe;
  if (!probe) return '';
  return html`<details>
    <summary>Risk probe · ${probe.passed ? (probe.reported?.status ?? 'recorded') : 'not established'}</summary>
    <p>${probe.reason ?? probe.reported?.evidence}</p>
    <p class="hint">${probe.observed ? 'Peyton recorded the command before the first reported file change.' : 'No matching probe command was observed before reported file changes.'} ${probe.limitation ?? ''}</p>
  </details>`;
}

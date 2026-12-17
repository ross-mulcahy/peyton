import { html } from './html.js';

const impact = count => (count === 1 ? '1 ticket depends on this' : count + ' tickets depend on this');

// Display the owner's actual criteria. Never infer a pass, permission, or executable step from text.
export function manualCriteria(acceptance = '') {
  return acceptance
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:\d+[.)]|[-*])?\s*/, ''))
    .filter(line =>
      /\b(?:live use|owner (?:must|confirms?|observes?)|manual confirmation|in person|manually (?:confirm|verify|check))\b/i.test(
        line
      )
    );
}

export function awaitingObservation(ticket, job) {
  const receipt = ticket.recoveryReceipt;
  return (
    !!receipt &&
    !ticket.executionBlocker &&
    ticket.status === 'ready' &&
    receipt.revision === ticket.revision &&
    !!receipt.missionId &&
    !!receipt.runId &&
    !!receipt.phaseId &&
    receipt.phaseId === ticket.phases?.find(p => p.status !== 'completed')?.id &&
    job?.status === 'paused' &&
    !job.manualPause &&
    job.waitingOn === 'owner'
  );
}

export function blockerGuidance(ticket, summary, project) {
  const recovered = summary.observationPending;
  if (!recovered && (!summary.technicalHold || ticket.executionBlocker?.owner !== 'peyton')) return null;
  const blocker = recovered ? ticket.recoveryReceipt.previousBlocker : ticket.executionBlocker;
  const criteria = manualCriteria(ticket.acceptance);
  const pair = criteria.some(
    line =>
      /\bsigned\b/i.test(line) && /\b(?:next|successive|second|both|two)\b/i.test(line) && /\bbuilds?\b/i.test(line)
  );
  const evidence = [blocker?.reason, blocker?.nextAction].join(' ');
  const transition =
    blocker?.kind === 'capability_unavailable' &&
    /\bcross[ -]build|\bsuccessive builds?|\bsuccessor build/i.test(evidence);
  const audit =
    /\b(?:audit|scan)\b/i.test(evidence) && /\b(?:credential|redacted|secret|preferences|logs)\b/i.test(evidence);
  return {
    recovered,
    criteria,
    pair,
    transition,
    audit,
    reason: blocker?.reason,
    next: blocker?.nextAction,
    level: project?.autonomy ?? 'L1',

    ticketId: ticket.id
  };
}

function explanation(guide) {
  if (guide.recovered) return 'Local checks passed. The queue is paused for your observation.';
  if (!guide.transition) return guide.reason;
  return guide.audit
    ? 'Peyton still needs a comparison of two signed builds and a credential audit for this revision.'
    : 'Peyton still needs a comparison of two successive signed builds for this revision.';
}

export function homeBlockers(progress) {
  const rows = progress
    .flatMap(({ project, blocked, observations }) =>
      [...blocked, ...observations].map(({ ticket, step }) => ({
        ticket,
        project,
        step,
        guide: blockerGuidance(ticket, step, project)
      }))
    )
    .sort((a, b) => b.step.unblocks.length - a.step.unblocks.length);
  if (!rows.length) return '';
  const row = ({ ticket, project, step, guide }) => html`<article class="home-row">
    <div><p class="hint">PT-${ticket.id.slice(0, 5).toUpperCase()} · ${project.name} · ${impact(step.unblocks.length)}</p>
    <h3>${ticket.title}</h3><p>${guide ? explanation(guide) : step.next}</p></div>
    <button class="button" type="button" data-action="ticket" data-id="${ticket.id}">${guide?.criteria.length ? 'See manual steps' : 'View blocker'}</button>
    </article>`;
  return html`<section class="panel home-blockers"><h2>Blocking progress · ${rows.length}</h2>${row(rows[0])}
    ${rows.length > 1 && html`<details><summary>${rows.length - 1} more ${rows.length === 2 ? 'blocker' : 'blockers'}</summary>${rows.slice(1).map(row)}</details>`}
  </section>`;
}

export function blockerMarkup(guide, count, progress) {
  const { recovered, pair, criteria, level, transition, audit } = guide;
  return html`<div class="blocker-guide">
  <h2>${recovered ? 'Your live check is pending' : 'Blocked on Peyton'} · ${impact(count)}</h2>
  <p>${explanation(guide)}</p>
  ${
    !recovered &&
    (transition
      ? html`<p><strong>How to unblock Peyton</strong> · Ask whoever runs Peyton on this Mac to enable a one-time signed build comparison${audit ? ' and read-only audit' : ''} for PT-${guide.ticketId.slice(0, 5).toUpperCase()}. ${level !== 'L4' && html`This project uses ${level}. `}With L4 enabled, open <strong>New mission</strong> and choose <strong>Investigate the highest-impact blocker only</strong> if it names this ticket.</p>`
      : guide.next && html`<p class="prewrap"><strong>Peyton’s next step</strong> · ${guide.next}</p>`)
  }
  ${
    criteria.length || recovered
      ? html`<h3>How to check manually</h3>
    ${criteria.map(line => html`<p><strong>Acceptance criterion</strong> · ${line}</p>`)}<ol>
    ${
      pair &&
      html`<li>Get two consecutive signed builds for this ticket in separate folders. If both links open the same app, stop and request separate copies. Skip disposable test builds.</li>
    <li>Open the first build. Check its number in About and try the action above. Only grant access if you recognise the app and the request.</li>
    <li>Quit the first app completely. Open the second, check its build number and repeat the same action. Note whether the prompt returns.</li>`
    }
    <li>Choose <strong>Record observation</strong> and describe ${pair ? 'both build numbers and what happened on each' : 'what you tried, the version and what happened'}. Include failures or anything you couldn’t test.</li></ol>`
      : html`<p>If you have new evidence, record the version, what you tried and the result.</p>`
  }
  <p class="hint">Saving queues a Peyton assessment. ${!recovered && html`Your observation cannot clear the technical hold by itself. `}Acceptance stays with you. Leave out passwords, tokens and private content.</p>
  ${!recovered && transition && html`<details><summary>Saved technical details</summary><p class="prewrap">${guide.reason}</p><p class="prewrap">${guide.next}</p></details>`}
  ${progress && html`<details><summary>Progress &amp; details</summary><p>Completed · ${progress.completed.join(' · ') || 'No phases completed yet.'}</p><p>Pending · ${progress.remaining.join(' · ') || 'Nothing.'}</p></details>`}
  </div>`;
}

export function blockerActions(guide) {
  return html`<span class="badge neutral">${guide.recovered ? 'Check pending' : 'Blocked'}</span>
    <button type="button" class="button primary" data-action="record-observation" data-id="${guide.ticketId}">Record observation</button>
    <button type="button" class="button" data-action="ticket-focus-section" data-id="results">View evidence</button>
    <button type="button" class="button" data-action="ask-peyton">Ask about this ticket</button>`;
}

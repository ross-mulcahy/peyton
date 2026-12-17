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

export function needsBuildPair(acceptance) {
  return manualCriteria(acceptance).some(
    line =>
      /\bsigned\b/i.test(line) && /\b(?:next|successive|second|both|two)\b/i.test(line) && /\bbuilds?\b/i.test(line)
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
  const recovered = summary.observationPending || summary.observationRecorded;
  if (!recovered && (!summary.technicalHold || ticket.executionBlocker?.owner !== 'peyton')) return null;
  const blocker = recovered ? ticket.recoveryReceipt.previousBlocker : ticket.executionBlocker;
  const criteria = manualCriteria(ticket.acceptance);
  const pair = needsBuildPair(ticket.acceptance);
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
    comparison: pair ? ticket.comparison : null,
    transition,
    audit,
    reason: blocker?.reason,
    next: blocker?.nextAction,
    level: project?.autonomy ?? 'L1',

    ticketId: ticket.id
  };
}

function explanation(guide) {
  if (guide.comparison?.observation)
    return (
      'Observation saved for builds ' +
      guide.comparison.builds.map(b => b.build).join(' and ') +
      '. No repeat test needed.' +
      (guide.recovered ? ' Peyton has the results for assessment.' : '')
    );
  if (guide.comparison)
    return (
      'Both signed builds are ready to try. ' +
      (guide.recovered ? 'Peyton is waiting for your observation.' : 'The technical checks are still separate.')
    );
  if (guide.pair) return 'Peyton can prepare both signed apps from this ticket. No manual build is needed.';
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
    <button class="button" type="button" data-action="ticket" data-id="${ticket.id}">${guide?.comparison?.observation ? 'View results' : guide?.pair ? (guide.comparison ? 'View builds' : 'Prepare builds') : guide?.criteria.length ? 'See manual steps' : 'View blocker'}</button>
    </article>`;
  return html`<section class="panel home-blockers"><h2>Blocking progress · ${rows.length}</h2>${row(rows[0])}
    ${rows.length > 1 && html`<details><summary>${rows.length - 1} more ${rows.length === 2 ? 'blocker' : 'blockers'}</summary>${rows.slice(1).map(row)}</details>`}
  </section>`;
}

export function blockerMarkup(guide, count, progress) {
  const { recovered, pair, criteria, transition, audit } = guide;
  const observation = guide.comparison?.observation;
  return html`<div class="blocker-guide">
  <h2>${pair && !guide.comparison ? 'Peyton prepares the builds' : recovered ? (observation ? 'Observation saved' : 'Your live check is pending') : 'Blocked on Peyton'} · ${impact(count)}</h2>
  <p>${explanation(guide)}</p>
  ${
    !recovered &&
    (transition
      ? html`<p>Peyton still needs the automated signed build comparison${audit ? ' and read-only audit' : ''}. These are separate from trying the apps. Other tickets can continue.</p>`
      : guide.next && html`<p class="prewrap"><strong>Peyton’s next step</strong> · ${guide.next}</p>`)
  }
  ${
    observation
      ? html`<h3>Your reported results</h3>
    ${guide.comparison.builds.map((b, index) => html`<p><strong>${b.label}</strong> · ${observation.results[index]}</p>`)}
    <details><summary>Comparison apps and corrections</summary>
    ${guide.comparison.builds.map((b, index) => html`<button class="button" type="button" data-action="show-comparison" data-id="${guide.ticketId}" data-index="${index}">Show Build ${b.build} in Finder</button>`)}
    <button type="button" class="button" data-action="record-observation" data-id="${guide.ticketId}">Update observation</button>
    <button type="button" class="button" data-action="prepare-comparison" data-id="${guide.ticketId}">Prepare two new builds</button>
    </details>`
      : criteria.length || recovered
        ? html`<h3>${pair ? 'Compare signed builds' : 'How to check manually'}</h3>
    ${pair && !guide.comparison && html`<p>Peyton builds, signs and tests two consecutive versions in separate folders. Your project and the original app stay unchanged.</p>`}
    ${criteria.map(line => html`<p><strong>Acceptance criterion</strong> · ${line}</p>`)}
    ${
      pair &&
      guide.comparison &&
      html`<ol>${guide.comparison.builds.map(
        (
          build,
          index
        ) => html`<li>${index ? 'Quit the first app completely, then open' : 'Open'} <strong>${build.label}</strong>. ${index ? 'Repeat the same action and check whether the prompt returns.' : 'Check the number in About and try the action above. Only grant access if you recognise the request.'}
    <button class="button" type="button" data-action="show-comparison" data-id="${guide.ticketId}" data-index="${index}">Show Build ${build.build} in Finder</button></li>`
      )}</ol>`
    }
    ${(!pair || guide.comparison) && html`<p>Choose <strong>Record observation</strong> and describe what happened. Include failures or anything you couldn’t test.</p>`}`
        : html`<p>If you have new evidence, record the version, what you tried and the result.</p>`
  }
  ${!observation && html`<p class="hint">Saving an observation queues a Peyton assessment. ${!recovered && html`Your observation cannot clear the technical hold by itself. `}Acceptance stays with you. Leave out passwords, tokens and private content.</p>`}
  ${!recovered && transition && html`<details><summary>Saved technical details</summary><p class="prewrap">${guide.reason}</p><p class="prewrap">${guide.next}</p></details>`}
  ${progress && html`<details><summary>Progress &amp; details</summary><p>Completed · ${progress.completed.join(' · ') || 'No phases completed yet.'}</p><p>Pending · ${progress.remaining.join(' · ') || 'Nothing.'}</p></details>`}
  </div>`;
}

export function blockerActions(guide) {
  return html`<span class="badge neutral">${guide.comparison?.observation ? 'Observation saved' : guide.recovered ? 'Check pending' : 'Blocked'}</span>
    ${!guide.comparison?.observation && guide.pair && html`<button type="button" class="button ${guide.comparison ? '' : 'primary'}" data-action="prepare-comparison" data-id="${guide.ticketId}">${guide.comparison ? 'Prepare two new builds' : 'Prepare both builds'}</button>`}
    ${!guide.comparison?.observation && (!guide.pair || guide.comparison) && html`<button type="button" class="button primary" data-action="record-observation" data-id="${guide.ticketId}">Record observation</button>`}
    <button type="button" class="button" data-action="ticket-focus-section" data-id="results">View evidence</button>
    <button type="button" class="button" data-action="ask-peyton">Ask about this ticket</button>`;
}

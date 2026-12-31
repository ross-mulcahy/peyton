import { saveWarning } from './save-warning.js';
import { approvalPanel } from './approve-examples.js';
import { roadmap, weeklyReviewAt, reviewSummary } from './roadmap.js';
export { roadmap };
import { html } from './html.js';
import { providerDisplay, providerName } from './provider-display.js';
import { reviewerFor } from './space-spending.js';
import { customerTasks, examplesForUpdate } from './customer-examples.js';
import { restorePanel } from './private-restore.js';
import { outcomeQuestions } from './private-questions.js';

function exampleChanges(history, row) {
  if (!row.product) return '';
  const examples = examplesForUpdate(history, row);
  if (!examples?.length) return '';
  return html`<details><summary>Change an existing example</summary>
    <p class="hint">Peyton keeps checking every example unless you approve a change here. This applies to the update you are requesting.</p>
    <label class="field">Which example?
      <select name="exampleOriginal"><option value="">Keep every example</option>${examples.map((example, i) => html`<option value="${JSON.stringify(example)}">${i + 1}. ${example.task} — ${example.steps.at(-1).value}</option>`)}</select>
    </label>
    <label class="field">What should change?
      <select name="exampleAction"><option value="">Choose a change</option><option value="replace">Change the expected result</option><option value="retire">Stop checking this example</option></select>
    </label>
    <label class="field">New result, if changing it<input name="exampleExpected" maxlength="180" placeholder="Exact words the app should show"></label>
    <label><input type="checkbox" name="approveExampleChange" value="yes"> I approve this change to the selected example.</label>
  </details>`;
}

const open = row => !['delivered', 'withdrawn', 'cancelled'].includes(row.status);
const link = (action, id, title) =>
  html`<button type="button" class="button" data-action="${action}" data-id="${id}">${title}</button>`;
function suggestion(history, site) {
  const faults = site?.healthHistory?.filter(h => ['rolled_back', 'blocked'].includes(h.status)).length ?? 0;
  if (faults)
    return (
      'Peyton recorded ' +
      faults +
      ' service interruptions or rollbacks. Prioritise a recovery screen that protects unfinished work.'
    );
  const repairs = history.filter(h => h.repairOf && h.status === 'delivered').length;
  if (repairs)
    return 'After ' + repairs + ' verified repairs, expand checks to cover the next action after the repaired step.';
  if (history.filter(h => h.feedbackFor && h.status === 'delivered').length >= 2)
    return 'You have refined this product at least twice. Check whether the most common task could take fewer steps.';
  if (history.at(-1)?.acceptedAt && !history.at(-1)?.journey)
    return 'The last handoff relied on automated tests and review. For a web product, add a browser check of the main customer task.';
  return '';
}

export function managerStatus(data, project, decisions = 0) {
  const belongs = row => row.projectId === project.id && row.workspace === project.workspace && !row.deletedAt;
  const history = (data.objectives ?? []).filter(r => belongs(r) && r.status !== 'cancelled');
  if (!history.length) return null;
  const site = data.projectSites?.find(belongs);
  const pending = history.filter(open);
  const row = pending.find(r => r.repairOf) ?? pending[0] ?? history.at(-1);
  const currentApp =
    !!row.release &&
    site?.active === row.release &&
    site.objectiveId === row.id &&
    !site.stopped &&
    !site.rolledBack &&
    site.status === 'healthy';
  const live = currentApp && Date.parse(site.nextCheckAt) > Date.now();
  const previousLive =
    open(row) &&
    !!row.feedbackFor &&
    !!site?.active &&
    site.objectiveId === row.feedbackFor &&
    !site.stopped &&
    !site.rolledBack &&
    site.status === 'healthy' &&
    Date.parse(site.nextCheckAt) > Date.now() &&
    history.some(
      prior =>
        prior.id === row.feedbackFor &&
        prior.status === 'delivered' &&
        prior.release === site.active &&
        prior.proof?.length
    );
  const tickets = (data.tickets ?? []).filter(
    t => belongs(t) && t.objectiveId === row.id && row.ticketIds?.includes(t.id)
  );
  const held = data.queue?.some(
    j => belongs(j) && tickets.some(t => t.id === j.ticketId) && ['paused', 'awaiting_approval'].includes(j.status)
  );
  const retry = data.queue?.find(
    j => belongs(j) && tickets.some(t => t.id === j.ticketId) && Date.parse(j.retryWorkerAt) > Date.now()
  );
  const latestRun = (data.runs ?? []).find(
    r =>
      r.projectId === project.id &&
      (!r.workspace || r.workspace === project.workspace) &&
      r.status === 'running' &&
      tickets.some(t => t.id === r.ticketId)
  );
  const checked = tickets.filter(
    t => t.verified?.tree && t.verified.revision === t.revision && ['review', 'done'].includes(t.status)
  ).length;
  const proven =
    row.status === 'delivered' &&
    row.proof?.length > 0 &&
    tickets.length === row.ticketIds.length &&
    tickets.every(t =>
      row.proof.some(
        p =>
          p.ticketId === t.id &&
          p.revision === t.revision &&
          p.tree === t.verified?.tree &&
          ['review', 'done'].includes(t.status) &&
          !t.workCopy?.revertedAt
      )
    );
  const ready = proven && (!row.release || live);
  const waitingForCheck = proven && currentApp && !live;
  let status;
  if (decisions) status = 'A decision needs your attention below.';
  else if (row.status === 'withdrawn') status = 'This version was withdrawn.';
  else if (row.status === 'awaiting_display') status = 'Review the display change before Peyton switches versions.';
  else if (open(row) && data.queueSettings?.paused) status = 'Work is paused.';
  else if (row.status === 'held' || held)
    status = 'Work is on hold. Peyton has kept the last results. No new attempt is scheduled for this step.';
  else if (open(row) && retry)
    status = 'Peyton will reconnect at ' + new Date(retry.retryWorkerAt).toLocaleTimeString() + '.';
  else if (open(row) && row.retryAt) status = 'Peyton will retry after ' + new Date(row.retryAt).toLocaleString() + '.';
  else if (row.repairOf && open(row)) status = 'A repair is in progress or waiting to start.';
  else if (row.status === 'queued') status = 'Waiting to start.';
  else if (row.status === 'awaiting_examples') status = 'Review the proposed examples before building.';
  else if (row.status === 'planning') status = 'Peyton is planning the work.';
  else if (row.status === 'building') {
    if (latestRun?.type === 'review') status = 'An independent reviewer is checking the changes.';
    else if (latestRun?.type === 'verification') status = 'Peyton is testing the result.';
    else if (row.ticketIds?.length && checked === row.ticketIds.length)
      status = 'Peyton is checking the finished version before delivery.';
    else status = 'Peyton is building and checking your changes.';
  } else if (ready && site?.saveHealth?.rejected) status = 'The app opens, but a save was rejected.';
  else if (site?.restorePoint?.undo && !site.stopped && site.status === 'healthy')
    status = 'Restored version ready to open.';
  else if (!ready) status = 'A previous check passed. The current result has not been confirmed.';
  else status = row.acceptedAt ? 'You accepted this result.' : 'Ready for you to try.';
  return {
    row,
    live,
    previousLive,
    site,
    ready,
    waitingForCheck,
    status,
    checked,
    waiting: pending.length,
    ideas: roadmap(row, history, site),
    idea: row.product ? null : suggestion(history, site)
  };
}

export function managerCard(state, project, decisions) {
  if (state.workspace !== project.workspace) return '';
  const info = managerStatus(state.data, project, decisions);
  if (!info) return '';
  const { row, live, previousLive, site, ready, status, checked, waiting, idea, ideas } = info;
  const review = reviewerFor(state),
    grant = state.data.projectAllowances?.[project.id];
  const paid = providerDisplay(row.provider).metered;
  const canBuild =
    review?.enabled &&
    review.provider === row.provider &&
    state.data.connections?.[row.provider]?.available &&
    state.data.providerPolicies?.[state.workspace]?.includes(row.provider) &&
    (!paid ||
      (grant?.active &&
        grant.includeGoals &&
        grant.provider === row.provider &&
        !grant.uncertain &&
        grant.maxUsd > grant.spentUsd &&
        Date.parse(grant.expiresAt) > Date.now()));
  const warning = saveWarning(site);
  const restored = site?.restorePoint?.dataOnly
    ? 'Your saved data is back. Undo the restore to return to the later saves in this version.'
    : 'Your previous app and saved data are back. Undo the restore to return to the newer version.';
  const field = (name, value) => html`<input type="hidden" name="${name}" id="${name}-${row.id}" value="${value}">`;
  const watch = site?.outcomeWatch;
  const latest =
    state.data.objectives.filter(r => r.projectId === project.id && r.workspace === project.workspace).at(-1)?.id ===
    row.id;
  const weekly = !!row.ownership?.weeklySince && !row.ownership.stoppedAt;
  const managing =
    latest &&
    (weekly || (row.ownership?.remaining > 0 && !row.ownership.stoppedAt && Date.parse(row.expiresAt) > Date.now()));
  const renewing = weekly && row.ownership.renew;
  const recent = row.roadmapReviews?.at(-1);
  const latestReview = renewing && recent?.since === row.ownership.weeklySince ? recent : null;
  const reviewAt = Math.max(weeklyReviewAt(row), Date.parse(latestReview?.nextAt) || 0);
  const binding = html`<input type="hidden" name="deliveryId" value="${row.id}"><input type="hidden" name="deliveryAt" value="${row.updatedAt}">`;
  const route = '/api/projects/' + project.id + '/objectives';
  return html`<article class="panel home-card delivery-manager"><h3>${project.name}</h3>
 <p class="prewrap">${row.repairOf ? 'Restore the last working experience' : row.ownership?.parent ? row.brief.split('\n')[0] : row.brief}</p>
 ${open(row) && row.ticketIds?.length > 0 && html`<label>${checked} of ${row.ticketIds.length} steps verified<progress value="${checked}" max="${row.ticketIds.length}"></progress></label>`}
 <p><strong>${status}</strong>${waiting > 1 && html` ${waiting - 1} more goals waiting.`}</p>
 ${warning}
 ${restorePanel(site)}
 ${ready && !warning && html`<p>Automated checks and independent review passed. ${live ? 'The private app is healthy. Peyton continues checking it while the service is running.' : 'Your result is in a separate project copy.'}</p>`}
 ${previousLive && html`<p>You can keep using the current app while Peyton works on the update.</p>`}
 ${site && !live && !previousLive && html`<p>${site.stopped ? 'Private app stopped.' : site.restorePoint?.undo && site.status === 'healthy' ? restored : site.rolledBack ? 'Peyton restored an earlier version.' : 'The latest release has no current health confirmation.'}</p>`}
 ${approvalPanel(row)}
 ${row.status !== 'awaiting_examples' && row.product && html`<p><strong>${ready ? 'Tested at desktop and phone screen sizes' : row.verifiedAt ? 'Previously tested' : 'What Peyton will check'}</strong> · ${row.product.outcome.task}</p>`}
 ${row.status !== 'awaiting_examples' && row.product?.alternative && html`<p>Second example · ${row.product.alternative.task}</p>`}
 ${
   row.status !== 'awaiting_examples' &&
   customerTasks(row)
     .slice(row.product?.alternative ? 2 : 1)
     .map(task => html`<p>Previous result to preserve · ${task.task}</p>`)
 }
 ${row.ownership?.parent && html`<p>Peyton picked this improvement after ${row.ownership.healthyChecks} successful checks. ${row.ownership.proposal?.benefit}</p>`}
 ${latestReview && html`<p>${reviewSummary(latestReview)}</p>`}
 ${
   managing &&
   html`${weekly ? html`<p>Weekly improvements are on. ${renewing && 'Peyton reviews the results before choosing any new work. '}Peyton waits seven days after each delivery and needs three healthy checks. ${ready && (!renewing && !ideas.length ? 'No new suggestions to build.' : reviewAt > Date.now() ? 'Next review from ' + new Date(reviewAt).toLocaleString() + '.' : 'Waiting for a fresh check and available capacity.')}</p>` : html`<p>Automatic improvements · Up to ${row.ownership.remaining} more by ${new Date(row.expiresAt).toLocaleDateString()}. Peyton waits for three healthy checks before choosing the next suggestion. Giving new feedback ends this cycle.</p>`}
 <form data-objective="${project.id}">${binding}<input type="hidden" name="stopOwnership" value="yes"><button class="button" type="submit">Stop future improvements</button></form>`
 }
 ${row.ownership?.stoppedAt && html`<p>Future improvements stopped. Current work and health checks continue.</p>`}
 ${
   latest &&
   ready &&
   canBuild &&
   !paid &&
   !renewing &&
   project.privateApp &&
   row.product?.alternative &&
   live &&
   html`<details><summary>${weekly ? 'Review results before choosing new work' : 'Keep improving weekly'}</summary>
 <p>Peyton can choose, test and privately deploy one suggestion per week using your subscription, starting in seven days. This replaces any shorter schedule and continues through feedback and repairs until you stop it here. ${row.autoRepair && 'Peyton can also make one repair per release following repeated failures.'}</p>
 <form data-objective="${project.id}">${binding}<input type="hidden" name="startWeekly" value="yes"><input type="hidden" name="provider" value="${row.provider}"><input type="hidden" name="updatedAt" value="${project.updatedAt}"><p class="hint">With a results review, Peyton can suggest fresh ideas or skip a week. It uses up to one extra planning session each week, your decisions, verified examples and daily save totals. These counts include no names or saved content.</p>
 ${weekly ? html`<input type="hidden" name="renewRoadmap" value="yes">` : html`<label><input type="checkbox" name="renewRoadmap" value="yes"> Review results before choosing new work</label>`}
 <button type="submit" class="button">${weekly ? 'Enable weekly results reviews' : 'Start weekly improvements'}</button></form></details>`
 }
 ${watch && watch.objective === row.id && watch.lastPass && html`<p class="hint">Last successful repeat check · ${new Date(watch.lastPass).toLocaleString()} · ${watch.passed} passed · ${watch.missed} missed</p>`}
 <div class="actions">
 ${(live || previousLive || (site?.restorePoint?.undo && !site.stopped && site.status === 'healthy')) && html`<form data-site="${project.id}"><input type="hidden" name="action" value="open"><input type="hidden" name="updatedAt" value="${site.updatedAt}"><button type="submit" class="button primary">Open app</button></form>`}
 ${ready && !live && link('ticket', row.ticketIds.at(-1), 'View result')}
 ${ready && !row.acceptedAt && html`<form data-objective="${project.id}">${binding}<input type="hidden" name="acceptDelivery" value="yes"><button type="submit" class="button">This meets my goal</button></form>`}
 ${link('project-history', project.id, 'Project history')}${link('project', project.id, 'Open project')}
 </div>
 ${ready && !row.acceptedAt && html`<p class="hint">Accepting records your feedback. It does not change original files or grant more access.</p>`}
 ${
   ready &&
   ideas.length > 0 &&
   html`<details><summary>Suggested next steps (${ideas.length})</summary><p class="hint">Peyton prioritises reliability after an incident until three spaced checks pass. Otherwise ease of use comes first. ${managing ? 'Dismiss any suggestion you want Peyton to skip.' : 'Nothing starts until you choose it.'}</p><ol>${ideas.map(
     entry => html`<li><strong>${entry.change}</strong><p>${entry.benefit}</p><p>Success means ${entry.measure}</p>
 <div class="actions">${canBuild && html`<form data-objective="${project.id}">${binding}<input type="hidden" name="feedback" value="yes"><input type="hidden" name="ideaIndex" value="${entry.index}"><input type="hidden" name="provider" value="${row.provider}"><input type="hidden" name="updatedAt" value="${project.updatedAt}"><input type="hidden" name="grantId" value="${paid ? grant.grantId : ''}"><input type="hidden" name="deploy" value="on"><input type="hidden" name="autoRepair" value="${row.autoRepair ? 'on' : 'off'}"><button type="submit" class="button">Build this improvement</button></form>`}
 <form data-objective="${project.id}">${binding}<input type="hidden" name="ideaIndex" value="${entry.index}"><input type="hidden" name="dismissIdea" value="yes"><button type="submit" class="button">Dismiss</button></form></div></li>`
   )}</ol>
 ${canBuild && html`<p class="hint">Building updates this private app after testing and review. ${providerName(row.provider)} receives relevant files and results. ${paid ? 'Remaining project allowance $' + Math.max(0, grant.maxUsd - grant.spentUsd).toFixed(2) : 'Uses your subscription.'} ${row.autoRepair ? 'Includes one automatic repair.' : ''}</p>`}</details>`
 }
 ${ready && idea && html`<p class="notice">Suggested improvement · ${idea} Nothing has been scheduled.</p>`}
 ${
   (ready || info.waitingForCheck) &&
   canBuild &&
   html`<details><summary>Give feedback</summary>
 ${info.waitingForCheck && html`<p>Peyton will check the app before using your feedback.</p>`}
 <form id="feedback-${row.id}" action="${route}" method="post" data-objective="${project.id}">
 ${field('deliveryId', row.id)}${field('deliveryAt', row.updatedAt)}${field('updatedAt', project.updatedAt)}${field('provider', row.provider)}${field('grantId', paid ? grant.grantId : '')}${field('feedback', 'yes')}${field('deploy', row.journey ? 'on' : 'off')}${field('autoRepair', row.autoRepair ? 'on' : 'off')}
 <div class="field"><label for="comment-${row.id}">What would you like to change?</label><textarea id="comment-${row.id}" rows="3" name="brief" required maxlength="12000"></textarea></div>
 ${exampleChanges(state.data.objectives, row)}
 ${project.privateApp && outcomeQuestions()}
 <p class="hint">${project.privateApp ? 'Only you can open this app on this computer. Peyton will propose examples for approval, then build and check your changes' : 'Peyton will plan, build and check your changes'}${row.journey ? ' and update this private app' : ''}. ${row.autoRepair ? 'Includes one repair for repeated failures. ' : ''}${providerName(row.provider)} receives relevant files and results. ${paid ? 'Uses your remaining project allowance of up to $' + Math.max(0, grant.maxUsd - grant.spentUsd).toFixed(2) + '.' : 'Uses your existing subscription.'}</p>
 <button type="submit" class="button primary">${project.privateApp ? 'Propose examples' : 'Build these changes'}</button></form></details>`
 }
 </article>`;
}

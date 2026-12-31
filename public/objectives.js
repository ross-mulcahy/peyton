import { saveWarning } from './save-warning.js';
import { restorePanel } from './private-restore.js';
import { outcomeQuestions, selectedChecks } from './private-questions.js';
import { approvalPanel } from './approve-examples.js';
import { html } from './html.js';
import { providerDisplay, providerName } from './provider-display.js';
import { reviewerFor } from './space-spending.js';

const labels = {
  queued: 'Waiting',
  planning: 'Planning',
  awaiting_examples: 'Review examples',
  awaiting_display: 'Review display change',
  building: 'Building',
  delivered: 'Verified',
  withdrawn: 'Withdrawn',
  held: 'On hold'
};
function sitePanel(project, site) {
  if (!site) return '';
  const warning = saveWarning(site);
  const action = (value, label) =>
    html`<form data-site="${project.id}"><input type="hidden" name="action" value="${value}"><input type="hidden" name="updatedAt" value="${site.updatedAt}"><button type="submit" class="button">${label}</button></form>`;
  return html`<section class="notice">
    <strong>Private app · ${warning && site.status === 'healthy' ? 'Check saving' : (site.status ?? 'starting')}</strong>
    ${warning}
    ${restorePanel(site)}
    ${site.rolledBack && html`<p>Restored the previous release. Your data stays in the same project database.</p>`}
    ${site.databaseProtection && html`<p>${site.databaseProtection.status === 'verified' ? 'Last verified recovery copy' : 'Recovery copy unavailable'} · ${new Date(site.databaseProtection.checkedAt).toLocaleString()}</p>`}
    ${site.databaseRecoveries?.length > 0 && html`<p>Peyton restored the app database on ${new Date(site.databaseRecoveries.at(-1).at).toLocaleString()}. See project history for details.</p>`}
    ${site.checkedAt && html`<p>Last check ${new Date(site.checkedAt).toLocaleString()} · ${site.active?.slice(0, 8) ?? 'No active release'}</p>`}
    ${!site.stopped && site.nextCheckAt && html`<p>${site.journeyMonitored ? 'Startup plus desktop and mobile checks' : 'Startup only'} · Next check due ${new Date(site.nextCheckAt).toLocaleTimeString()}</p>`}
    ${
      site.healthHistory?.length > 0 &&
      html`<details><summary>Recent health changes</summary><ol>${site.healthHistory
        .slice()
        .reverse()
        .map(
          e =>
            html`<li>${new Date(e.at).toLocaleString()} · ${e.recovery === 'reconnected' && e.status === 'healthy' ? 'Private connection restored and checked' : e.status}${e.reason && html` · ${e.reason.replace(/^journey:(desktop|mobile):/, '$1 step ')}`}</li>`
        )}</ol></details>`
    }
    <div class="actions">
    ${site.status === 'healthy' && action('open', 'Open app')}
    ${site.stopped ? action('start', 'Start app') : html`${action('check', 'Check now')}${action('stop', 'Stop app')}`}
    </div>
  </section>`;
}
export function objectiveBoard(state, project) {
  if (!project?.adoption) return '';
  const site = state.data.projectSites?.find(s => s.projectId === project.id && s.workspace === project.workspace);
  const reviewer = reviewerFor(state),
    provider = reviewer?.provider;
  const worker = providerDisplay(provider),
    grant = state.data.projectAllowances?.[project.id];
  const goals = (state.data.objectives ?? []).filter(row => row.projectId === project.id);
  const pending = goals.filter(row => !['delivered', 'withdrawn'].includes(row.status));
  const canFund =
    grant?.active &&
    grant.includeGoals &&
    grant.provider === provider &&
    !grant.uncertain &&
    grant.spentUsd < grant.maxUsd &&
    Date.parse(grant.expiresAt) > Date.now() &&
    reviewer?.deepseekMaxUsdPerTicket > 0;
  const requires = [];
  if (project.autonomy !== 'L3' || project.folderAccess?.mode !== 'read-write' || !project.testProfile?.enabled)
    requires.push('In Edit project choose L3, read and write access and an enabled test profile.');
  if (
    !reviewer?.enabled ||
    !worker.localFiles ||
    (!worker.toolLoop && worker.metered) ||
    !state.data.providerPolicies?.[project.workspace]?.includes(provider)
  )
    requires.push(
      'In Spending controls select a permitted coding worker as the named reviewer. Choose a subscription or a direct coding API.'
    );
  else if (!state.data.connections?.[provider]?.available) requires.push('Connect the selected worker first.');
  else if (worker.metered && !canFund)
    requires.push('Confirm a positive review allowance and include project goals in Automatic ticket execution.');
  const active = goals.filter(x => x.status === 'delivered').length;
  return html`<details class="context-disclosure" id="project-goals" ${(pending.length > 0 || !!site) && 'open'}>
   <summary>Project goals · ${pending.length} pending · ${active} verified</summary>
   ${sitePanel(project, site)}
   <p>Tell Peyton what you want to achieve. Peyton plans, builds and checks the result in a separate copy. Try the result and give feedback from Home. Original files stay separate until you choose to apply changes.</p>
   ${state.data.queueSettings?.paused && html`<p class="notice">The queue is paused. Your goals will wait.</p>`}
   ${
     goals.length > 0 &&
     html`<ol class="row-list">${goals.map(
       row => html`<li class="list-row"><div><strong>${labels[row.status] ?? row.status} · ${providerName(row.provider)}</strong><p class="prewrap">${row.brief}</p>
   ${row.reason && html`<details><summary>${row.retryAt ? 'Peyton has scheduled another check' : 'Delivery details'}</summary><p class="notice">${row.reason}</p></details>`}
   ${approvalPanel(row)}
   ${row.release && html`<p>Deployed · ${row.release.slice(0, 8)}</p>`}
   ${row.status === 'held' && !!row.journey && !!row.ticketIds?.length && html`<form data-objective="${project.id}"><input type="hidden" name="retry" value="${row.id}"><input type="hidden" name="updatedAt" value="${row.updatedAt}"><button class="button" type="submit">Retry deployment</button></form>`}
   ${row.runId && html`<button class="text-button" type="button" data-action="run" data-id="${row.runId}">View plan</button>`}</div>
   ${['held', 'queued'].includes(row.status) && html`<form data-objective="${project.id}"><input type="hidden" name="cancel" value="${row.id}"><button type="submit" class="button">Remove goal</button></form>`}</li>`
     )}</ol>`
   }
   ${
     requires.length
       ? html`<ul>${requires.map(item => html`<li>${item}</li>`)}</ul>`
       : html`<form data-objective="${project.id}" id="project-goal-form">
     <input type="hidden" name="updatedAt" value="${project.updatedAt}"><input type="hidden" name="provider" value="${provider}"><input type="hidden" name="grantId" value="${worker.metered ? grant.grantId : ''}">
     <div class="field"><label for="project-goal">What should Peyton deliver next?</label><textarea id="project-goal" name="brief" rows="3" maxlength="12000" required></textarea></div>
     ${project.privateApp && outcomeQuestions()}
     <div class="checkbox"><input type="checkbox" name="deploy" id="goal-deploy" ${project.privateApp && 'checked disabled'}><label for="goal-deploy">Deploy the verified web app privately on this computer</label></div>
     ${project.privateApp && html`<input type="hidden" name="deploy" value="on">`}
     <p class="hint">Only you can open this app on this computer. The private app can save its own data. Peyton checks desktop and phone layouts, monitors it while running and can restore the previous healthy version.</p>
     <div class="checkbox"><input type="checkbox" name="autoRepair" id="goal-repair" checked><label for="goal-repair">If deployed, allow one automatic repair ticket after repeated startup or interaction failures within the original time and spending limits.</label></div>
     ${!project.privateApp && project.adoption?.languages?.some(l => l.name === 'JavaScript') && html`<label class="checkbox"><input type="checkbox" name="checkExamples">Propose examples to check a calculation or function before building</label>`}
     <p class="hint">${providerName(provider)} · ${worker.metered ? grant.model + ' · $' + grant.spentUsd + ' of $' + grant.maxUsd + ' used or reserved for project work including planning and review.' : 'Uses your existing subscription.'} Private apps and calculations wait for your approval of the examples. Other goals start when ready within seven days. The provider receives relevant project files and test results.</p>
     <button class="button primary" type="submit">Submit goal</button>
   </form>`
   }
 </details>`;
}

export async function submitObjective(form, values, state, api) {
  if (form.dataset?.site) {
    await api('/api/projects/' + form.dataset.site + '/private-site', {
      workspace: state.workspace,
      action: values.action,
      ...(['restore', 'dismissRecovery'].includes(values.action) ? { restoreId: values.restoreId } : {}),
      ...(values.action === 'dismissRecovery' ? { confirmDismiss: values.confirmDismiss } : {}),
      updatedAt: values.updatedAt
    });
    return true;
  }
  const projectId = form.dataset?.objective;
  if (!projectId) return false;
  if (values.approveDisplay) {
    await api('/api/projects/' + projectId + '/objectives', {
      workspace: state.workspace,
      approveDisplay: values.approveDisplay,
      receipt: values.receipt,
      updatedAt: values.updatedAt,
      proposal: values.proposal,
      approve: true
    });
    return true;
  }
  if (values.approveExamples) {
    await api('/api/projects/' + projectId + '/objectives', {
      workspace: state.workspace,
      approveExamples: values.approveExamples,
      proposal: values.proposal,
      approve: true
    });
    return true;
  }
  let exampleChange;
  if (
    values.feedback === 'yes' &&
    (values.exampleOriginal || values.exampleAction || values.exampleExpected || values.approveExampleChange)
  ) {
    const action = values.exampleAction;
    const expected = values.exampleExpected?.trim();
    if (!values.exampleOriginal || !['retire', 'replace'].includes(action) || values.approveExampleChange !== 'yes')
      throw Error('Select an example and approve the change, or leave these options blank to keep all examples.');
    if ((action === 'replace') !== !!expected)
      throw Error('Enter a new result only when changing the expected result.');
    exampleChange = {
      original: JSON.parse(values.exampleOriginal),
      action,
      approved: true,
      ...(expected ? { expected } : {})
    };
  }
  const binding = {
    deliveryId: values.deliveryId,
    deliveryAt: values.deliveryAt,
    ...(values.ideaIndex != null ? { ideaIndex: Number(values.ideaIndex) } : {})
  };
  const data =
    values.startWeekly === 'yes'
      ? {
          ...binding,
          startWeekly: true,
          ...(values.renewRoadmap === 'yes' ? { renewRoadmap: true } : {}),
          approve: true,
          provider: values.provider,
          updatedAt: values.updatedAt
        }
      : values.stopOwnership === 'yes'
        ? { ...binding, stopOwnership: true }
        : values.dismissIdea === 'yes'
          ? { ...binding, dismissIdea: true }
          : values.acceptDelivery === 'yes'
            ? { ...binding, acceptDelivery: true }
            : values.retry
              ? { retry: values.retry, updatedAt: values.updatedAt }
              : values.cancel
                ? {
                    cancel: values.cancel,
                    ...(values.proposal ? { proposal: values.proposal, updatedAt: values.updatedAt } : {})
                  }
                : {
                    ...(values.feedback === 'yes' ? { ...binding, feedback: true } : {}),
                    ...(exampleChange ? { exampleChange } : {}),
                    ...(values.checkExamples === 'on' ? { checkExamples: true } : {}),
                    brief: values.brief,
                    ...selectedChecks(values),
                    deploy: values.deploy === 'on',
                    autoRepair: values.autoRepair === 'on',
                    updatedAt: values.updatedAt,
                    provider: values.provider,
                    grantId: values.grantId || null,
                    approve: true
                  };
  await api('/api/projects/' + projectId + '/objectives', { workspace: state.workspace, ...data });
  return true;
}

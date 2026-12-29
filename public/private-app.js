import { html } from './html.js';
import { choice, reviewerFor } from './space-spending.js';
import { providerDisplay, providerName } from './provider-display.js';

export function privateAppPanel(state) {
  const review = reviewerFor(state),
    provider = review?.provider;
  const worker = providerDisplay(provider),
    paid = worker.metered;
  const connection = paid && choice(state, provider);
  const ready =
    review?.enabled &&
    state.data.providerPolicies?.[state.workspace]?.includes(provider) &&
    worker.localFiles &&
    state.data.connections?.[provider]?.available &&
    (!paid || (worker.toolLoop && connection && review.deepseekMaxUsdPerTicket > 0));
  return html`<details class="context-disclosure" id="private-app-panel">
   <summary>Build a private web app from a goal</summary>
   ${
     ready
       ? html`<form id="private-app-form">
    <p>Peyton creates a new writable project in ${state.workspace === 'work' ? 'Work' : 'Personal'}. ${providerName(provider)} plans and builds the tickets and reviews changes in a fresh session. Peyton runs tests, checks desktop and mobile, and deploys a private app on this computer.</p>
    <input type="hidden" name="provider" value="${provider}">
    <div class="field"><label for="private-name">App name</label><input id="private-name" name="name" required maxlength="100"></div>
    <div class="field"><label for="private-goal">What should the app do?</label><textarea rows="4" name="brief" id="private-goal" required maxlength="12000"></textarea></div>
    ${
      paid
        ? html`<div class="field"><label for="private-ceiling">Seven-day project limit in USD · ${connection.model}</label><input id="private-ceiling" name="maxUsd" type="number" step="0.01" min="0.01" max="10000" required>
    <input type="hidden" name="model" value="${connection.model}"><input type="hidden" name="checkedAt" value="${connection.checkedAt}"><input type="hidden" name="rateAt" value="${connection.rateAt}">
    <p class="hint">Starting authorizes planning, execution and automatic review under this ceiling, including follow-up goals and newly queued work. Ticket review limits still apply. Estimates can differ from invoices.</p></div>`
        : html`<p class="hint">Uses your existing subscription.</p>`
    }
    <p class="hint">The worker receives the goal, source and test results. The app can read and write its own SQLite data. Chrome and Gitleaks are required.</p>
    <div class="checkbox"><input type="checkbox" name="autoRepair" id="private-repair" checked><label for="private-repair">Allow one repair per release after repeated failures. The same seven-day limit applies unless weekly improvements are active.</label></div>
    ${
      !paid &&
      html`<div class="field"><label for="private-improve">After delivery</label><select name="manageProduct" id="private-improve"><option value="off">Only make changes I request</option><option value="on">Up to two improvements in the first seven days</option><option value="weekly">Keep improving weekly until I stop it</option><option value="renew">Review results and improve weekly</option></select>
    <p class="hint">With automatic improvements, Peyton chooses, tests and privately deploys changes using your subscription after three healthy checks. Weekly improvements wait at least seven days after each release and continue through feedback and repairs. Stop them from Home.</p><p class="hint">Review results adds one planning session at most each week. Peyton uses successful checks, your decisions and daily save totals to choose a change or skip a week. Save totals contain no names or saved content.</p></div>`
    }
    <button class="button primary" type="submit">Build and deploy privately</button>
    <p role="status"></p></form>`
       : html`<p class="hint">Connect a coding worker and select it for independent review in Spending controls. For an API worker, confirm prices and set a positive review allowance first.</p>`
   }
   </details>`;
}

export function bindPrivateApp(projectForm, { api, workspace, created }) {
  const form = projectForm.parentElement.querySelector('#private-app-form');
  if (!form) return;
  const requestId = crypto.randomUUID();
  form.addEventListener('submit', async event => {
    event.preventDefault();
    event.stopPropagation();
    const button = form.querySelector('button'),
      status = form.querySelector('[role=status]');
    if (button.disabled) return;
    const values = Object.fromEntries(new FormData(form));
    button.disabled = true;
    status.textContent = 'Preparing the private project…';
    try {
      const project = await api('/api/private-apps', {
        ...values,
        workspace,
        requestId,
        autoRepair: values.autoRepair === 'on',
        manageProduct: values.manageProduct === 'on',
        weekly: ['weekly', 'renew'].includes(values.manageProduct),
        ...(values.manageProduct === 'renew' ? { renewRoadmap: true } : {}),
        approve: true,
        ...(values.maxUsd ? { maxUsd: Number(values.maxUsd) } : {})
      });
      if (form.isConnected) await created(project);
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
    }
  });
}

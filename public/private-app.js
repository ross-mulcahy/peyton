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
    <div class="checkbox"><input type="checkbox" name="autoRepair" id="private-repair" checked><label for="private-repair">Allow one automatic repair ticket after repeated startup or interaction failures within the same seven-day limit.</label></div>
    ${!paid && html`<div class="checkbox"><input type="checkbox" name="manageProduct" id="private-improve"><label for="private-improve">Keep improving this app for up to seven days. After three healthy checks per release, Peyton can choose, build and privately deploy up to two improvements using your subscription. You can stop future improvements from Home.</label></div>`}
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

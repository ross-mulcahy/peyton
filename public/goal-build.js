import { html } from './html.js';

export function createGoalBuild({ state, api, refresh, notify, openDialog, modal }) {
  function view(progress, runs) {
    const builds = progress.filter(row => row.project.goalProject).toReversed();
    const available = state.data.goalAvailable?.[state.workspace] !== false;
    return html`<section class="panel"><div class="toolbar"><h2>Build from a goal</h2><button class="button primary" type="button" data-action="goal-build" ${!available && 'disabled'}>Build from goal</button></div>
  <p>${available ? 'Describe the result. Peyton plans the tickets, builds and tests each change, then delivers a local copy for feedback.' : 'Goal builds need a subscription worker and independent review enabled in this Space.'}</p>
  ${builds.map(({ project, mission, total, verified, active }) => {
    const plan = runs.find(r => r.projectId === project.id && r.goal);
    const delivery = mission?.delivery;
    const preview =
      delivery && project.goalWeb && delivery.viewports?.includes('desktop') && delivery.viewports.includes('mobile');
    const deployment = delivery && project.goalWeb && state.data.goalDeployments?.[project.id];
    const online = deployment?.status === 'online' && /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(deployment.url);
    const working = runs.filter(r => r.projectId === project.id && r.ticketId && r.status === 'running');
    const team = active?.parallel?.status === 'running';
    const planning = plan?.status === 'running';
    const building = mission?.status === 'running';
    const status = delivery
      ? online
        ? 'Deployed locally'
        : 'Delivered'
      : planning
        ? 'Planning'
        : building
          ? mission.packaging
            ? 'Checking final build'
            : state.data.queueSettings?.paused
              ? 'Paused'
              : 'Building'
          : 'Stopped';
    return html`<article class="home-row"><div><p class="hint">${project.goalWeb ? 'Web · ' : project.goalRuntime === 'python' ? 'Python · ' : project.goalRuntime === 'node' ? 'Node.js · ' : ''}${status}${total > 0 && html` · ${verified} of ${total} tickets verified`}</p><h3>${project.name}</h3>
   ${total > 0 && html`<progress aria-label="Tickets verified" max="${total}" value="${verified}"></progress>`}
   ${delivery ? html`<p>${delivery.files} files · ${delivery.tests.count} ${delivery.tests.count === 1 ? 'test' : 'tests'} passed in a clean copy.${delivery.viewports?.length && ' Desktop and mobile checks passed.'} ${preview ? 'Preview in Chrome for 10 minutes. Preview data is temporary.' : 'Start with README.md.'}</p><p class="prewrap">${delivery.path}</p>` : html`<p>${planning ? 'Turning your goal into tickets' : building ? (working.length > 1 ? 'Working on two independent tickets' : team ? 'Two programmers are working on this ticket' : active?.phaseName || 'Working through the plan') : mission?.stopReason || plan?.goalError || plan?.error || project.goalError || 'No build delivered.'}</p>`}
   ${online ? html`<p><a class="button" target="_blank" rel="noopener noreferrer" href="${deployment.url}">Open app</a> ${deployment.url}</p><p class="hint">Available on this Mac while Peyton is open. Data saved in your browser stays with this address.</p>` : deployment && deployment.status !== 'offline' && html`<p>${deployment.status === 'starting' ? 'Starting local app…' : deployment.reason || 'Local app unavailable. See README.md.'}</p>`}
   <details><summary>Goal and progress</summary><p class="prewrap">${project.brief}</p><ol>${(
     plan?.importedTicketIds ?? []
   ).map(id => {
     const t = state.data.tickets.find(t => t.id === id);
     return (
       t &&
       html`<li>${t.title} · ${t.verified ? 'Verified' : t.status}${t.concurrent && ' · Independent ticket'}${t.dependencies?.length === 2 && ' · Integrates both tickets'}</li>`
     );
   })}</ol></details></div>
   <div class="actions">${preview && deployment?.status !== 'starting' && html`<button type="button" class="button" data-action="${online ? 'goal-offline' : 'goal-deploy'}" data-id="${project.id}">${online ? 'Stop local app' : 'Start local app'}</button>`}${preview && html`<button type="button" class="button" data-action="goal-preview" data-id="${project.id}">Preview app</button>`}${delivery && html`<button type="button" class="button" data-action="goal-reveal" data-id="${project.id}">Show in Finder</button><button type="button" class="button primary" data-action="goal-build" data-id="${project.id}" ${!available && 'disabled'}>Give feedback</button>`}${(planning || building) && html`<button type="button" class="button" data-action="goal-stop" data-id="${project.id}">Stop</button>`}</div></article>`;
  })}</section>`;
  }
  async function handle(action, key) {
    if (!['goal-build', 'goal-stop', 'goal-reveal', 'goal-preview', 'goal-deploy', 'goal-offline'].includes(action))
      return false;
    const previous =
      key && state.data.projects.find(p => p.id === key && p.workspace === state.workspace && p.goalProject);
    if (key && !previous) throw Error('Refresh the current Space.');
    if (action === 'goal-build') {
      openDialog(
        action,
        key || '',
        previous ? 'Give feedback' : 'Build from goal',
        String(html`<form id="goal-build-form">
    <div class="field"><label for="customer-goal">${previous ? 'What should change in the next build?' : 'What should the finished product do?'}</label><textarea id="customer-goal" name="goal" rows="6" required maxlength="8000" autofocus></textarea></div>
    <p class="hint">${previous ? 'Peyton starts from the delivered files and keeps the previous build.' : 'Peyton creates a new project under ~/Peyton Builds.'} Work starts immediately using your subscription. Local products only. Peyton checks each ticket in a clean copy. Verified web builds run on a private local address while Peyton is open. No paid API calls or public deployment.</p>
    <details><summary>Build options</summary>${!previous && html`<label>Product checks<select name="product"><option value="auto">Choose from the goal</option><option value="node">Node.js</option><option value="python">Python 3</option><option value="web">Static web app · Node.js and Chrome</option></select></label>`}<div class="field"><label>Minutes<input name="maxMinutes" type="number" min="1" max="1440" required value="720"></label><label>Tokens<input name="maxTokens" type="number" min="1000" max="90000000" required value="30000000"></label></div><p class="hint">Up to 32 tickets. Two workers can build independent tickets or parts of one ticket. Peyton combines the checked work automatically. All workers share the budget. A running model turn can exceed the remaining token budget.</p></details>
    <div class="form-footer"><button class="button primary" type="submit">Start build</button></div></form>`),
        previous?.name || 'Autonomous development'
      );
    } else if (action === 'goal-deploy' || action === 'goal-offline') {
      const deployment = await api('/api/goals/' + key + '/deployment', {
        workspace: state.workspace,
        action: action === 'goal-deploy' ? 'start' : 'stop'
      });
      if (deployment.status === 'blocked') notify(deployment.reason);
      await refresh();
    } else if (action === 'goal-preview') {
      await api('/api/goals/' + key + '/preview', { workspace: state.workspace });
      notify('Opened an offline Chrome preview. It closes after 10 minutes.');
    } else if (action === 'goal-reveal') {
      await api('/api/goals/' + key + '/reveal', { workspace: state.workspace });
    } else {
      const plan = state.data.runs.find(r => r.projectId === key && r.goal && r.status === 'running');
      if (plan) await api('/api/runs/' + plan.id + '/cancel', {});
      else await api('/api/projects/' + key + '/autopilot', { action: 'stop' });
      await refresh();
    }
    return true;
  }
  async function submit(form, values, dialog) {
    if (form.id !== 'goal-build-form') return false;
    await api('/api/goals', {
      workspace: state.workspace,
      goal: values.goal,
      ...(values.product ? { product: values.product } : {}),
      previousProjectId: dialog.key || undefined,
      maxMinutes: Number(values.maxMinutes),
      maxTokens: Number(values.maxTokens)
    });
    if (state.dialog?.key === dialog.key && state.dialog.kind === dialog.kind) modal.close();
    await refresh();
    notify('Build request received. Follow progress on Home.');
    return true;
  }
  return { view, handle, submit };
}

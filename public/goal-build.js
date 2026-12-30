import { distributedEvidence } from './goal-evidence.js';
import { goalRoadmapView } from './goal-roadmap.js';
import { careOption, createGoalCare } from './goal-care.js';
import { html } from './html.js';
import { accessQuestions } from './private-questions.js';
import { createGoalMembers, hostedHealth, sharingDetails } from './goal-members.js';

const teamSlug = /^[a-z0-9](?:(?:[a-z0-9]|-){0,61}[a-z0-9])?$/;
const siteURL = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:space\.fast|spacefast\.com)\/?$/;

const legacyDetails =
  'The app files are public. Only the owner can access the SQL data. Each update can be up to 24 KiB. Data has no expiry and the three previous states are retained. The owner key stays protected on this Mac. Browser sessions last 30 days.';

const hostedDetails =
  'The app files are public. The owner controls access to the private SQL data. Storage includes 1,024 records of up to 8 KiB each and a 24 KiB state document with no expiry. ' +
  sharingDetails +
  ' The owner key stays protected on this Mac. Browser sessions last up to 30 days.';

function liveRelease(project, mission) {
  const cloud = mission?.cloud;
  if (
    !project?.goalCloud ||
    project.workspace !== 'personal' ||
    project.deletedAt ||
    project.restoredAt ||
    cloud?.status !== 'live' ||
    typeof mission.delivery?.hash !== 'string' ||
    !mission.delivery.hash ||
    cloud.hash !== mission.delivery.hash ||
    typeof cloud.url !== 'string' ||
    cloud.url.length > 262 ||
    !siteURL.test(cloud.url)
  )
    return false;
  if (!project.goalPersistent) return !project.previousProjectId;
  return (
    !!project.goalWeb &&
    mission.status === 'finished' &&
    !!project.cloudRoot &&
    project.cloudRoot === cloud.root &&
    !!project.cloudTeam &&
    project.cloudTeam === cloud.team &&
    /^spc_[a-zA-Z0-9_-]+$/.test(cloud.spaceId) &&
    /^ver_[a-zA-Z0-9_-]+$/.test(cloud.versionId)
  );
}

function releaseControls(project, cloud) {
  return html`<div class="actions">
    <button type="button" class="button primary" data-action="goal-open" data-id="${project.id}">Open hosted app</button>
    ${cloud.protocol === 2 && html`<button type="button" class="button" data-action="goal-members" data-id="${project.id}">Manage members</button>`}
    ${cloud.previousProjectId && html`<button type="button" class="button" data-action="goal-rollback" data-id="${project.id}">Roll back to previous version</button>`}
    ${cloud.nextProjectId && html`<button type="button" class="button" data-action="goal-restore" data-id="${project.id}">Restore next version</button>`}
   </div>
   ${(cloud.previousProjectId || cloud.nextProjectId) && html`<p class="hint">Switching versions changes the hosted app only. Saved data stays unchanged.</p>`}`;
}

function publication(project, mission) {
  if (
    !project.goalCloud ||
    !mission?.delivery ||
    project.workspace !== 'personal' ||
    (project.previousProjectId && !project.goalPersistent)
  )
    return;
  const cloud = mission.cloud ?? {};
  const live = liveRelease(project, mission);
  const status = live
    ? cloud.protocol === 2 && ['unavailable', 'degraded'].includes(cloud.health?.status)
      ? 'Published on Spacefast'
      : 'Live on Spacefast'
    : cloud.status === 'publishing'
      ? 'Publishing to Spacefast'
      : cloud.status === 'blocked'
        ? 'Publication blocked'
        : cloud.status === 'superseded'
          ? 'Superseded by a newer version'
          : cloud.status === 'rolled-back'
            ? 'Rolled back to a previous version'
            : 'Public delivery unconfirmed';
  const audience = cloud.audience || 'Public';
  return html`<p><strong>${status}</strong> · Audience: ${audience}</p>
   ${live && (project.goalPersistent ? releaseControls(project, cloud) : html`<p><a class="button" target="_blank" rel="noopener noreferrer" href="${cloud.url}">Open public app</a> ${cloud.url}</p>`)}
   ${live && project.goalPersistent && cloud.protocol === 2 && hostedHealth(cloud)}
   ${cloud.reason && html`<p class="prewrap">${cloud.reason}</p>`}
   <p class="hint">${project.goalPersistent ? (cloud.protocol === 2 ? hostedDetails : legacyDetails) : 'Use fictional, non-sensitive data only. The public demo allows 24 KiB per anonymous workspace.'}</p>`;
}

function cloudOptions(update) {
  return html`<div id="goal-cloud-options" hidden>
    ${!update && html`<p class="notice" id="cloud-audience" hidden>After checks pass, Peyton will publish a new public Spacefast site for this team. Anyone can open it. Use fictional, non-sensitive data only in your goal and demo. The managed JSON API allows 24 KiB per anonymous workspace.</p>`}
    <p class="notice" id="persistent-audience" hidden>${update ? 'After checks pass, Peyton will update the existing Spacefast site in place.' : 'After checks pass, Peyton will publish a new Spacefast site for this team.'} ${hostedDetails} Keep secrets and sensitive data out of your goal and app files.</p>
    ${
      !update &&
      html`<div class="field"><label for="cloud-team">Spacefast team slug</label><input id="cloud-team" name="cloudTeam" type="text" disabled maxlength="63" pattern="${teamSlug.source.slice(1, -1)}" placeholder="example-team" spellcheck="false" autocapitalize="none" autocomplete="off" aria-describedby="cloud-audience persistent-audience cloud-requirements">
    <p id="cloud-requirements" class="hint">Use lowercase letters, digits and internal hyphens. Your Mac needs a signed-in Spacefast CLI and Gitleaks. Feedback builds stay local by default.</p></div>`
    }</div>`;
}

function syncCloudOptions(modal, update) {
  const panel = modal.querySelector?.('#goal-cloud-options');
  if (!panel) return;
  const product = modal.querySelector('[name="product"]');
  const team = panel.querySelector('[name="cloudTeam"]');
  const start = modal.querySelector('#goal-build-form button[type="submit"]');
  const sync = () => {
    const demo = product.value === 'cloud';
    const hosted = product.value === 'persistent';
    panel.hidden = !demo && !hosted;
    if (!update) panel.querySelector('#cloud-audience').hidden = !demo;
    panel.querySelector('#persistent-audience').hidden = !hosted;
    if (team) {
      team.disabled = panel.hidden;
      team.required = !panel.hidden;
      team.setAttribute('aria-describedby', (demo ? 'cloud-audience' : 'persistent-audience') + ' cloud-requirements');
    }
    start.textContent = demo
      ? 'Build and publish publicly'
      : hosted
        ? update
          ? 'Build and update hosted app'
          : 'Build and publish hosted app'
        : 'Start build';
  };
  product.addEventListener('change', sync);
  sync();
}

export function createGoalBuild({ state, api, refresh, notify, openDialog, modal }) {
  function currentRelease(project) {
    if (!project?.goalPersistent || state.workspace !== 'personal') return;
    const mission = state.data.autopilot?.find(m => m.projectId === project.id);
    if (liveRelease(project, mission)) return mission.cloud;
  }
  const members = createGoalMembers({ state, api, openDialog, modal, currentRelease });
  const care = createGoalCare({ state, api, refresh, openDialog, modal, notify });
  function view(progress, runs) {
    members.check();
    const builds = progress.filter(row => row.project.goalProject).toReversed();
    const ticketById = new Map((state.data.tickets ?? []).map(ticket => [ticket.id, ticket]));
    const runById = new Map(runs.map(run => [run.id, run]));
    const available = state.data.goalAvailable?.[state.workspace] !== false;
    return html`<section class="panel"><div class="toolbar"><h2>Build from a goal</h2><button class="button primary" type="button" data-action="goal-build" ${!available && 'disabled'}>Build from goal</button></div>
  <p>${available ? 'Describe the result you want. Peyton plans, builds and tests it for you. Follow progress in Project history or come back to try the finished product and give feedback.' : 'Goal builds need a subscription worker and independent review enabled in this Space.'}</p>
  ${care.portfolio(builds)}
  ${builds.map(({ project, mission, total, verified, active }) => {
    const plan = runs.find(r => r.projectId === project.id && r.goal);
    const roadmap = goalRoadmapView(mission, ticketById, runById);
    verified = mission?.progress?.counts?.verified ?? verified;
    const delivery = mission?.delivery;
    const checkedWeb =
      delivery && project.goalWeb && delivery.viewports?.includes('desktop') && delivery.viewports.includes('mobile');
    const site = project.goalSelfHosted && state.data.guestSites?.[project.id];
    const activeRelease =
      typeof site === 'string' &&
      /^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?$/.test(site) &&
      state.workspace === 'personal' &&
      project.workspace === state.workspace &&
      !project.deletedAt &&
      !project.goalHandedOff &&
      !project.restoredAt &&
      mission?.projectId === project.id &&
      mission.status === 'finished' &&
      !!delivery?.hash;
    const hasApi = project.goalApi || project.goalCloud;
    const preview = checkedWeb && !hasApi && !state.data.linuxHost;
    const deployment = delivery && project.goalWeb && state.data.goalDeployments?.[project.id];
    const online = deployment?.status === 'online' && /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(deployment.url);
    const working = runs.filter(r => r.projectId === project.id && r.ticketId && r.status === 'running');
    const team = active?.parallel?.status === 'running';
    const planning = plan?.status === 'running';
    const building = mission?.status === 'running';
    const status = delivery
      ? activeRelease
        ? 'Active server release'
        : online
          ? 'Deployed locally'
          : project.goalCloud || project.goalSelfHosted
            ? 'Local build ready'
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
    const product = hasApi
      ? 'Web + API'
      : project.goalWeb
        ? 'Web'
        : project.goalRuntime === 'python'
          ? 'Python'
          : project.goalRuntime === 'node'
            ? 'Node.js'
            : '';
    const activity =
      working.length > 1
        ? 'Working on ' + working.length + ' independent tickets'
        : team
          ? 'Two programmers are working on this ticket'
          : active?.phaseName || 'Working through the plan';
    return html`<article class="home-row goal-row"><div><p class="hint">${product && product + ' · '}${status}${total > 0 && html` · ${verified} of ${total} ${total === 1 ? 'ticket' : 'tickets'} verified`}</p><h3>${project.name}</h3>
   ${total > 0 && html`<progress aria-label="Tickets verified" max="${total}" value="${verified}"></progress>`}
   ${roadmap?.summary}
   ${delivery ? html`<p>${delivery.files} files · ${delivery.tests.count} ${delivery.tests.count === 1 ? 'test' : 'tests'} passed in a clean copy.${checkedWeb && ' Desktop and mobile checks passed.'}${delivery.team && html` ${delivery.team.sharedTextChecks ? 'A viewer on a phone saw the editor’s saved change.' : delivery.team.writes ? 'A second account could read the saved change.' : 'Sharing was tested with a sample record.'} Peyton also checked read-only access, conflicting edits and removed access.`} ${preview ? 'Preview in Chrome for 10 minutes. Preview data is temporary.' : 'Start with README.md.'}</p><p class="prewrap">${delivery.path}</p>` : html`<p>${planning ? 'Turning your goal into tickets' : building ? activity : mission?.stopReason || plan?.goalError || plan?.error || project.goalError || 'No build delivered.'}</p>`}
   ${distributedEvidence(delivery?.receipts)}
   ${project.goalHandedOff && html`<p class="notice">Ownership handed off. Continue maintenance and feedback on the receiving coordinator.</p>`}
   ${project.goalImported && !project.goalHandedOff && html`<p>Imported verified build. Earlier ticket history stays on the previous coordinator.</p>`}
   ${project.goalSelfHosted && !project.goalHandedOff && html`<p class="hint">Self-hosted project <code>${project.id}</code>. Local previews are temporary. A configured server checks new builds before switching releases.</p>`}
   ${activeRelease && html`<p><a class="button primary" href="${site}" target="_blank" rel="noopener noreferrer">Open self-hosted app</a> ${site}</p>`}
   ${care.view(project, mission)}
   ${publication(project, mission)}
   ${online ? html`<p><a class="button" target="_blank" rel="noopener noreferrer" href="${deployment.url}">${hasApi ? 'Open local app' : 'Open app'}</a> ${deployment.url}</p><p class="hint">${state.data.linuxHost ? 'Forward this app’s port over SSH before opening it from another device.' : 'Available on this Mac while Peyton is open.'} ${hasApi ? 'Local API data is held in memory and resets when the app restarts.' : 'Data saved in your browser stays with this address.'}</p>` : deployment && deployment.status !== 'offline' && html`<p>${deployment.status === 'starting' ? 'Starting local app…' : deployment.reason || 'Local app unavailable. See README.md.'}</p>`}
   <details><summary>Goal and progress</summary><p class="prewrap">${project.brief}</p>${
     roadmap?.details ??
     html`<ol>${(plan?.importedTicketIds ?? []).map(id => {
       const t = ticketById.get(id);
       return (
         t &&
         html`<li>${t.title} · ${t.verified ? 'Verified' : t.status}${t.concurrent && ' · Independent ticket'}${t.dependencies?.length > 1 && ' · Integrates ' + t.dependencies.length + ' tickets'}</li>`
       );
     })}</ol>`
   }</details></div>
   <div class="actions"><button type="button" class="text-button" data-action="project-history" data-id="${project.id}">Project history</button>${checkedWeb && deployment?.status !== 'starting' && html`<button type="button" class="button" data-action="${online ? 'goal-offline' : 'goal-deploy'}" data-id="${project.id}">${online ? 'Stop local app' : 'Start local app'}</button>`}${preview && html`<button type="button" class="button" data-action="goal-preview" data-id="${project.id}">Preview app</button>`}${delivery && !state.data.linuxHost && html`<button type="button" class="button" data-action="goal-reveal" data-id="${project.id}">Show in Finder</button>`}${delivery && !project.goalHandedOff && html`<button type="button" class="button primary" data-action="goal-build" data-id="${project.id}" ${!available && 'disabled'}>Give feedback</button>`}${(planning || building) && html`<button type="button" class="button" data-action="goal-stop" data-id="${project.id}">Stop</button>`}</div></article>`;
  })}</section>`;
  }
  async function handle(action, key) {
    if (action.startsWith('care-')) return care.handle(action, key);
    if (await members.handle(action, key)) return true;
    const release = ['goal-open', 'goal-rollback', 'goal-restore'].includes(action);
    if (
      !release &&
      !['goal-build', 'goal-stop', 'goal-reveal', 'goal-preview', 'goal-deploy', 'goal-offline'].includes(action)
    )
      return false;
    const previous =
      key && state.data.projects.find(p => p.id === key && p.workspace === state.workspace && p.goalProject);
    if (key && !previous) throw Error('Refresh the current Space.');
    if (release) {
      const cloud = currentRelease(previous);
      if (
        !cloud ||
        (action === 'goal-rollback' && !cloud.previousProjectId) ||
        (action === 'goal-restore' && !cloud.nextProjectId)
      )
        throw Error('Refresh the current hosted release.');
      await api('/api/goals/' + key + '/release', {
        workspace: state.workspace,
        action: action.slice('goal-'.length),
        expectedVersion: cloud.versionId
      });
      await refresh();
    } else if (action === 'goal-build') {
      if (previous?.goalHandedOff) throw Error('Give feedback on the receiving coordinator.');
      const update = !!currentRelease(previous);
      const personal = !previous && state.workspace === 'personal';
      const offerCloud = personal && !state.data.linuxHost;
      openDialog(
        action,
        key || '',
        previous ? 'Give feedback' : 'Build from goal',
        String(html`<form id="goal-build-form">
    <div class="field"><label for="customer-goal">${previous ? 'What should change in the next build?' : 'What should the finished product do?'}</label><textarea id="customer-goal" name="goal" rows="6" required maxlength="8000" autofocus></textarea></div>
    <p class="hint">${previous ? 'Peyton starts from the delivered files and keeps the previous build.' : state.data.linuxHost ? 'Peyton creates a new project on this server.' : 'Peyton creates a new project under ~/Peyton Builds.'} Work starts immediately using your subscription. Peyton checks each ticket in a clean copy. ${previous?.goalSelfHosted ? 'A configured self-hosted site follows this feedback build after verification.' : update ? 'Feedback creates a local revision unless you choose to update the hosted app.' : previous?.goalCloud || previous?.goalApi ? 'Feedback creates a local revision and leaves the public site unchanged.' : 'Verified web builds run on a private local address while Peyton is open.'}</p>
    ${!previous && html`<div class="field"><label for="goal-product">Product</label><select id="goal-product" name="product"><option value="auto">Choose from the goal · local</option><option value="node">Node.js</option><option value="python">Python 3</option><option value="web">Static web app · Node.js and Chrome</option>${personal && html`<option value="self-hosted">Self-hosted web app · private SQL on your server</option>`}${offerCloud && html`<option value="cloud">Web app + managed JSON API · public Spacefast site</option><option value="persistent">Hosted web app · public files and private SQL data</option>`}</select></div>`}
    ${!previous && html`<fieldset id="local-access"><legend>Access</legend><p>Local web apps open for you on this computer only. For access on a phone or by another person, you need a shared app.</p>${accessQuestions()}</fieldset>`}
    ${update && html`<div class="field"><label for="goal-product">Delivery</label><select id="goal-product" name="product"><option value="">Local revision only</option><option value="persistent">Update the existing hosted app</option></select></div>`}
    ${personal && html`<div id="self-hosted-hint" hidden><p class="hint">Self-hosted builds use the SQL service on your server. A configured automatic site publishes the verified app files and follows feedback builds. Use synthetic data only. Local preview data resets on restart.</p>${careOption()}</div>`}
    ${(offerCloud || update) && cloudOptions(update)}
    <details><summary>Build options</summary><div class="field"><label>Minutes<input name="maxMinutes" type="number" min="1" max="1440" required value="720"></label><label>Tokens<input name="maxTokens" type="number" min="1000" max="90000000" required value="30000000"></label></div><p class="hint">Peyton assigns up to 16 workers as independent tickets become ready. Peyton checks and combines their work across up to 64 tickets. All workers share the budget. A running model turn can exceed the remaining token budget.</p></details>
    <div class="form-footer"><button class="button primary" type="submit">Start build</button></div></form>`),
        previous?.name || 'Autonomous development'
      );
      if (offerCloud || update) syncCloudOptions(modal, update);
      const access = !previous && modal.querySelector?.('#local-access');
      if (access) {
        const product = modal.querySelector('[name="product"]');
        const syncAccess = () => {
          access.hidden = access.disabled = !['auto', 'web'].includes(product.value);
        };
        product.addEventListener('change', syncAccess);
        syncAccess();
      }
      const note = personal && modal.querySelector?.('#self-hosted-hint');
      if (note) {
        const selector = modal.querySelector('[name="product"]');
        const maintenance = note.querySelector?.('[name="care"]');
        const roadmap = note.querySelector?.('[name="roadmap"]');
        const continuous = note.querySelector?.('[name="continuous"]');
        const sync = () => {
          note.hidden = selector.value !== 'self-hosted';
          if (maintenance) maintenance.disabled = note.hidden;
          if (roadmap) roadmap.disabled = note.hidden || !maintenance?.checked;
          if (continuous) continuous.disabled = note.hidden || !maintenance?.checked || !roadmap?.checked;
        };
        selector.addEventListener('change', sync);
        maintenance?.addEventListener('change', sync);
        roadmap?.addEventListener('change', sync);
        sync();
      }
    } else if (action === 'goal-deploy' || action === 'goal-offline') {
      const deployment = await api('/api/goals/' + key + '/deployment', {
        workspace: state.workspace,
        action: action === 'goal-deploy' ? 'start' : 'stop'
      });
      if (deployment.status === 'blocked') notify(deployment.reason);
      await refresh();
    } else if (action === 'goal-preview') {
      if (previous?.goalCloud || previous?.goalApi) throw Error('Open the local app to use its managed API.');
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
    if (form.id === 'goal-care-form') return care.submit(form, values, dialog);
    if (await members.submit(form, values, dialog)) return true;
    if (form.id !== 'goal-build-form') return false;
    if (dialog.key && state.data.projects.find(p => p.id === dialog.key)?.goalHandedOff)
      throw Error('Give feedback on the receiving coordinator.');
    const updating = dialog.key && values.product === 'persistent';
    if (updating && !currentRelease(state.data.projects.find(p => p.id === dialog.key && p.goalProject)))
      throw Error('Refresh the current hosted release.');
    const product = dialog.key && !updating ? undefined : values.product;
    const cloud = !dialog.key && ['cloud', 'persistent'].includes(product);
    if (cloud && state.workspace !== 'personal') throw Error('Public builds are available only in Personal.');
    const cloudTeam = typeof values.cloudTeam === 'string' ? values.cloudTeam.trim() : '';
    if (cloud && !teamSlug.test(cloudTeam)) throw Error('Enter a valid Spacefast team slug.');
    await api('/api/goals', {
      workspace: state.workspace,
      goal: values.goal,
      ...(values.audience ? { audience: values.audience } : {}),
      ...(values.device ? { device: values.device } : {}),
      ...(product ? { product } : {}),
      ...(product === 'self-hosted' && state.workspace === 'personal' && values.care === 'on'
        ? {
            care: true,
            ...(values.roadmap === 'on' && { roadmap: true, ...(values.continuous === 'on' && { continuous: true }) })
          }
        : {}),
      ...(cloud ? { cloudTeam } : {}),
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

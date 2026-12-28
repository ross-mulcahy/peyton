import { html, raw } from './html.js';
import { adoptionPanel, adoptionReport } from './adoption.js';
import { privateAppPanel } from './private-app.js';

export function projectEditor({ project, workspace, state, active, planningUI, workCopyUI, signingUI, autonomyField }) {
  const write = !project || project.folderAccess?.mode === 'read-write';
  return html`${!project && state && privateAppPanel(state)}${!project && adoptionPanel(workspace)}
 ${project?.adoption && html`<details class="context-disclosure"><summary>Original project overview</summary>${adoptionReport(project.adoption)}</details>`}
 <form id="project-form" action="/api/projects" method="post">
 <div class="field"><label for="project-name">Project name *</label><input id="project-name" name="name" required maxlength="100" value="${project?.name}" autofocus></div>
 <div class="field"><label for="project-brief">Project brief</label><textarea id="project-brief" name="brief" rows="4" maxlength="20000" placeholder="Goals, audience and constraints for every ticket">${project?.brief}</textarea></div>
 <details><summary>Autonomy & run limits · ${project?.autonomy ?? 'L1'}</summary>${autonomyField(project)}
 <div class="field"><label for="project-run-limit">Run time limit · minutes</label><input id="project-run-limit" name="runTimeLimitMinutes" type="number" min="5" max="240" step="1" value="${project?.runTimeLimitMinutes}" placeholder="15"><p class="hint">Leave blank for the default of 15 minutes per AI run.</p></div></details>
 <details ${!project && 'open'}><summary>Project folder & integration</summary>
 <div class="field"><label for="project-path">Local project folder</label><p class="hint" id="path-help">${project?.adoption ? 'This folder is bound to the local inspection. Adopt a different folder as a new project.' : 'Optional absolute path for coding workers. Leave blank for text-only work.'}</p><input id="project-path" name="path" ${project?.adoption && 'readonly'} value="${project?.path}" placeholder="/Users/you/Projects/example" spellcheck="false" autocapitalize="none" aria-describedby="path-help"></div>
 <div class="field"><label for="project-folder-access">Default folder access for coding workers</label><select id="project-folder-access" name="folderAccess"><option value="read-only" ${!write && 'selected'}>Read-only</option><option value="read-write" ${write && 'selected'}>Read and write · persist for this folder</option></select><p class="hint">Saving authorizes this exact folder for future execution phases. Scoping and decision reviews stay read-only. Provider permissions and spending approvals still apply.</p></div>
 ${workCopyUI.isolationField(project)}</details>
 ${raw(planningUI.contextFields(project))}
 <div class="form-footer"><span class="hint">${workspace === 'work' ? 'Work' : 'Personal'} · <span id="authority-summary" aria-live="polite"></span></span><button class="button primary" type="submit">${project ? 'Save context' : 'Create project'}</button></div></form>
 ${
   project &&
   html`<details class="context-disclosure"><summary>Permissions & signing</summary>${raw(planningUI.permissionsMarkup(project))}${raw(signingUI.markup(project))}</details>
 <details class="context-disclosure"><summary>Project decisions</summary>${raw(planningUI.decisionsMarkup(project))}</details>
 <div class="form-footer"><button class="button danger" type="button" data-action="delete-item" data-kind="projects" data-id="${project.id}" ${active && 'disabled'}>Delete project</button></div>`
 }`;
}

export function authoritySummary(form) {
  const fields = form.elements;
  const summary = () =>
    [
      fields.autonomy.value,
      fields.path.value.trim() ? fields.folderAccess.value + ' · ' + fields.path.value.trim() : 'No folder',
      fields.isolation.value === 'ticket' ? 'Separate copies' : 'Shared',
      fields.integration.checked ? 'Integration required' : ''
    ]
      .filter(Boolean)
      .join(' · ');
  const original = summary();
  function update() {
    const current = summary();
    form.querySelector('#authority-summary').textContent =
      current === original ? current : 'Access changes from ' + original + ' to ' + current;
  }
  update();
  form.addEventListener('input', update);
  form.addEventListener(
    'invalid',
    e => {
      const group = e.target.closest('details');
      if (group) group.open = true;
    },
    true
  );
}

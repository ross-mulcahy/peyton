import { html } from './html.js';

export function adoptionReport(report, choose = false) {
  const section = (title, items) =>
    items.length && html`<h3>${title}</h3><ul>${items.map(item => html`<li>${item}</li>`)}</ul>`;
  return html`<section class="panel" aria-label="Existing project overview">
    <strong>${report.fileCount} screened files · ${report.testCount} test files</strong>
    <p>${report.languages.map(({ name, count }) => name + ' (' + count + ')').join(' · ')}</p>
    ${
      section(
        'Architecture signals',
        report.architecture.map(({ label, paths }) => label + ' · ' + paths.join(', '))
      ) || ''
    }
    ${section('Likely entry points', report.entrypoints) || ''}
    ${section('Project documentation', report.documents) || ''}
    ${section('Test examples', report.tests) || ''}
    ${section('What to verify', report.risks) || ''}
    ${
      choose
        ? html`<fieldset><legend>Optional tickets</legend><p class="hint">Selected tickets go to the board for review. No worker starts automatically.</p>
    ${report.drafts.map((draft, i) => html`<div class="field"><label class="check"><input type="checkbox" name="proposal" value="${i}">${draft.title}</label><p>${draft.requirements}</p><p class="hint">${draft.acceptance}</p></div>`)}
    </fieldset>`
        : section('Suggested tickets', report.proposals) || ''
    }
    <p class="hint">Source snapshot · <code>${report.fingerprint.slice(0, 12)}</code> · No code or tests were run.</p>
  </section>`;
}
export function adoptionPanel(workspace) {
  return html`<details id="adoption-panel" class="context-disclosure"><summary>Adopt an existing project</summary>
  <p class="hint">Inspect a local folder in ${workspace === 'work' ? 'Work' : 'Personal'}. Peyton reads supported source files locally, skips sensitive and ignored files, and leaves the folder unchanged.</p>
  <div class="field"><label for="adoption-folder">Existing project folder</label><input id="adoption-folder" placeholder="/Users/you/Projects/example" spellcheck="false" autocapitalize="none" maxlength="2000"></div>
  <button type="button" class="button" id="adoption-inspect">Inspect folder</button>
  <p role="status" id="adoption-status"></p><div id="adoption-preview"></div></details>`;
}

export function bindAdoption(form, { api, workspace, created }) {
  const panel = form.parentElement.querySelector('#adoption-panel');
  const folder = panel.querySelector('#adoption-folder');
  const inspect = panel.querySelector('#adoption-inspect');
  const status = panel.querySelector('#adoption-status');
  const preview = panel.querySelector('#adoption-preview');
  function reset() {
    preview.replaceChildren();
    status.textContent = '';
  }
  folder.addEventListener('input', reset);
  async function during(action) {
    if (inspect.disabled) return;
    folder.disabled = inspect.disabled = true;
    try {
      await action();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      folder.disabled = inspect.disabled = false;
    }
  }
  inspect.addEventListener('click', () =>
    during(async () => {
      reset();
      status.textContent = 'Inspecting local source…';
      const path = folder.value.trim();
      const report = await api('/api/adoption/inspect', { workspace, path });
      if (!panel.isConnected) return;
      status.textContent = 'Ready to adopt. Review the project details below.';
      preview.innerHTML = String(html`${adoptionReport(report, true)}
      <div class="field"><label for="adoption-name">Project name</label><input id="adoption-name" maxlength="100" value="${report.name}"></div>
      <div class="field"><label for="adoption-brief">What should Peyton work towards?</label><textarea rows="3" maxlength="20000" id="adoption-brief"></textarea></div>
      <p class="hint">Peyton saves the overview and suggested tickets as project context. Each ticket gets a separate source copy. Folder access starts read-only.</p>
      <button type="button" class="button primary" id="adoption-save">Adopt project</button>`);
      const save = preview.querySelector('#adoption-save');
      save.addEventListener('click', () =>
        during(async () => {
          save.disabled = true;
          status.textContent = 'Checking the folder again…';
          try {
            const project = await api('/api/adoption', {
              workspace,
              path,
              fingerprint: report.fingerprint,
              proposalIndexes: [...preview.querySelectorAll('input[name="proposal"]:checked')].map(input =>
                Number(input.value)
              ),
              name: preview.querySelector('#adoption-name').value.trim(),
              brief: preview.querySelector('#adoption-brief').value
            });
            if (panel.isConnected) await created(project);
          } finally {
            save.disabled = false;
          }
        })
      );
    })
  );
}

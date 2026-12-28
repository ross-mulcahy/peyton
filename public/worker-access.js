import { html } from './html.js';
import { providerDisplay } from './provider-display.js';

const projectWrites = project =>
  Boolean(project?.path && project.folderAccess?.mode === 'read-write' && project.folderAccess.path === project.path);

// A hidden model override for another worker can otherwise break a coding quote.
const modelOverrides = new WeakMap();
export function syncModelOverride(input, provider) {
  const saved = modelOverrides.get(input) ?? { models: new Map() };
  if (saved.provider === provider) return;
  if (saved.provider !== undefined) {
    saved.models.set(saved.provider, input.value);
    if (providerDisplay(provider).toolLoop || providerDisplay(saved.provider).toolLoop)
      input.value = saved.models.get(provider) ?? '';
  }
  saved.provider = provider;
  modelOverrides.set(input, saved);
}

export function fileAccessFields(project, id = 'run-access', coding = false) {
  return html`<div class="field">
    <label for="${id}">Project folder access</label>
    <select id="${id}" name="accessMode" aria-describedby="${id}-hint" ${!project?.path && 'disabled'}>
      <option value="inherit">Use project setting · ${projectWrites(project) ? 'Read and write' : 'Read-only'}</option>
      <option value="read-only" ${coding && 'selected'}>Read-only for this run</option>
      <option value="read-write">Read and write for this run</option>
    </select>
    <p class="hint" id="${id}-hint">${
      project?.path
        ? `Folder · ${project.path}. This selection applies to ${id === 'retry-access' ? 'this retry' : 'the queued phases'}. Change the project default in Edit project.`
        : 'Configure a project folder for file access.'
    }</p>
    ${
      id === 'run-access' &&
      html`<div data-coding-access hidden>
      <p class="hint" data-coding-hint role="status"></p>
      <p class="hint">Paid phases need a ticket budget and approval unless covered by a project allowance. <button class="text-button" type="button" data-action="ticket-focus-section" data-id="queue">Manage queue & spending</button></p>
    </div>`
    }
    ${coding && html`<p class="hint">Claude phases default to text only here. To enable coding, choose read and write or a writable project setting. Paid phases need approval unless covered by a project allowance.</p>`}
  </div>`;
}

// An existing text assignment must never silently inherit write access on upgrade.
// Polling and changing the access dropdown must preserve an explicit selection.
export function syncRunAccess(access, provider, project, busy) {
  const info = providerDisplay(provider);
  const coding = Boolean(info.toolLoop);
  if (coding && !access.dataset.otherAccess) {
    access.dataset.otherAccess = access.value;
    access.value = 'read-only';
  } else if (!coding && access.dataset.otherAccess) {
    access.value = access.dataset.otherAccess;
    delete access.dataset.otherAccess;
  }
  access.disabled = !info.localFiles || !project?.path || Boolean(busy);
  const details = access.parentElement.querySelector('[data-coding-access]');
  details.hidden = !coding;
  if (!coding) return;
  const hint = details.querySelector('[data-coding-hint]');
  const editable = access.value === 'read-write' || (access.value === 'inherit' && projectWrites(project));
  const message = !project?.path
    ? 'Claude will return one text response. Set a project folder in Edit project to enable coding.'
    : editable
      ? 'After approval, Claude can read and edit a screened copy. Peyton sends requested file text and test results to Anthropic. Changes require passing Node or Python tests.'
      : 'Claude will return one text response without opening files. Choose read and write to let Claude edit and test code.';
  if (hint.textContent !== message) hint.textContent = message;
}

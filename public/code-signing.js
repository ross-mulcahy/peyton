import { html } from './html.js';

// Code signing after checks, in Edit project. The owner loads Apple Development
// identities from the keychain, reviews exactly what Peyton will run, then
// approves it for this project. See docs/design/post-check-signing.md.
export function createSigningUI({ state, api, refresh, notify, projectDialog }) {
  let reviewed = null;
  const active = project =>
    project.signing?.status === 'approved' && project.signing.projectPath === (project.path || '');

  // The app the native checks launch, e.g. build/MyApp.app/Contents/MacOS/MyApp, is almost always the one to sign.
  const suggestedBundle = project => /^(.*?\.app)\//.exec(project.testProfile?.native?.executable ?? '')?.[1] ?? '';
  function markup(project) {
    const signing = project.signing;
    const busy = Boolean(state.data.active);
    return html`<section aria-labelledby="project-signing-heading">
      <h2 id="project-signing-heading">Code signing after checks</h2>
      <p class="hint">Optional. When every check passes, Peyton signs a copy of one app bundle with an Apple Development identity or a self-signed certificate you made on this Mac, outside the sandbox, keeps the signed copy in its own data folder, and runs the native smoke test on it. The project folder is never signed in place. Developer ID, notarization and uploads are not available.</p>
      ${
        active(project)
          ? html`<article class="panel">
              <h3>${signing.bundle}</h3>
              <p><strong>Approved</strong> · ${signing.identityName}${signing.identityKind === 'self-signed' ? ' (self-signed)' : ''}</p>
              <p>${signing.entitlements ? `Entitlements: ${signing.entitlements} (pinned)` : 'No entitlements file'}</p>
              <form data-form="revoke-signing" action="/api/projects/${project.id}/signing" method="post">
                <button type="submit" class="button danger" ${busy ? 'disabled' : ''}>Turn off code signing</button>
              </form>
            </article>`
          : html`<details>
              <summary>Set up code signing</summary>
              <form id="signing-form" action="/api/projects/${project.id}/signing" method="post">
                <div class="field">
                  <label for="signing-identity">Signing identity</label>
                  <select id="signing-identity" name="identitySha1" required>
                    <option value="">Load identities first</option>
                  </select>
                  <button type="button" class="button" data-action="signing-identities" data-id="${project.id}">Load from keychain</button>
                  <div id="signing-unusable" role="status"></div>
                </div>
                <div class="field">
                  <label for="signing-bundle">App bundle (project-relative, required)</label>
                  <input id="signing-bundle" name="bundle" required maxlength="500" placeholder="build/MyApp.app" value="${suggestedBundle(project)}" spellcheck="false" autocapitalize="none" aria-describedby="signing-bundle-help">
                  <p class="hint" id="signing-bundle-help">${suggestedBundle(project) ? 'Filled in from the app your checks launch. Change it if you sign a different bundle.' : 'The .app your build produces, relative to the project folder.'}</p>
                </div>
                <div class="field">
                  <label for="signing-entitlements">Entitlements file (optional)</label>
                  <input id="signing-entitlements" name="entitlements" maxlength="500" placeholder="MyApp.entitlements" spellcheck="false" autocapitalize="none">
                </div>
                <button type="submit" class="button">Review</button>
                <div id="signing-preview" role="region" aria-label="Signing review"></div>
              </form>
            </details>`
      }
    </section>`;
  }

  async function handleAction(action, key) {
    if (action === 'signing-identities') {
      const { identities, unusable = [] } = await api('/api/signing/identities', undefined, 'GET');
      document.getElementById('signing-unusable').innerHTML = String(
        unusable.length
          ? html`<div class="notice"><p><strong>Found in your keychain but macOS won’t sign with ${unusable.length === 1 ? 'it' : 'them'}:</strong></p><ul>${unusable.map(item => html`<li><strong>${item.name}</strong>: ${item.reason}</li>`)}</ul><p class="hint">Fix it, then Load from keychain again.</p></div>`
          : ''
      );
      const select = document.getElementById('signing-identity');
      select.innerHTML = String(
        identities.length
          ? html`${identities.map(item => html`<option value="${item.sha1}">${item.name}${item.kind === 'self-signed' ? ' · self-signed (this Mac only)' : ''}</option>`)}`
          : html`<option value="">No Apple Development or self-signed code-signing identity found</option>`
      );
      return true;
    }
    if (action === 'signing-approve') {
      const project = state.data.projects.find(p => p.id === key);
      if (!reviewed || reviewed.projectId !== key) throw new Error('Review the signing settings first.');
      await api(`/api/projects/${key}/signing`, {
        action: 'approve',
        approve: true,
        identitySha1: reviewed.identitySha1,
        bundle: reviewed.bundle,
        entitlements: reviewed.entitlements,
        entitlementsSha256: reviewed.entitlementsSha256,
        expectedUpdatedAt: project.updatedAt
      });
      reviewed = null;
      await refresh();
      projectDialog(key);
      notify('Code signing approved for this project. It runs after checks pass.');
      return true;
    }
    return false;
  }

  async function handleSubmit(form, values, dialog) {
    if (form.dataset.form === 'revoke-signing') {
      const project = state.data.projects.find(p => p.id === dialog.key);
      await api(`/api/projects/${project.id}/signing`, { action: 'revoke', expectedUpdatedAt: project.updatedAt });
      await refresh();
      projectDialog(project.id);
      notify('Code signing turned off for this project.');
      return true;
    }
    if (form.id !== 'signing-form') return false;
    const preview = await api(form.getAttribute('action'), {
      action: 'preview',
      identitySha1: values.identitySha1,
      bundle: values.bundle,
      entitlements: values.entitlements
    });
    reviewed = { ...preview, projectId: dialog.key };
    document.getElementById('signing-preview').innerHTML = String(html`<div class="notice">
      <p>Peyton will run, outside the sandbox, after every check passes:</p>
      <pre>/usr/bin/codesign ${preview.command.join(' ')}</pre>
      <p>Identity: ${preview.identityName}</p>
      ${preview.identityNote && html`<p><strong>${preview.identityNote}</strong></p>`}
      ${
        preview.riskyEntitlements.length > 0 &&
        html`<p><strong>These entitlements weaken macOS protections:</strong> ${preview.riskyEntitlements.join(', ')}</p>`
      }
      <button type="button" class="button primary" data-action="signing-approve" data-id="${dialog.key}">Approve for this project</button>
    </div>`);
    return true;
  }

  return { markup, handleAction, handleSubmit };
}

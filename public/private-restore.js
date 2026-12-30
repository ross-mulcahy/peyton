import { html } from './html.js';

export function restorePanel(site) {
  const point = site?.restorePoint;
  if (!point || site.stopped || site.active !== point.replacement || site.previous !== point.release) return '';
  return html`<details><summary>${point.undo ? 'Undo restore' : 'Restore a previous version'}</summary>
    <p>Reopen the app and its saved data from ${new Date(point.at).toLocaleString()}. Peyton will close the current app and keep a copy of today’s version and saves until the next update. Unsaved edits will be lost.</p>
    <form data-site="${site.projectId}"><input type="hidden" name="action" value="restore"><input type="hidden" name="restoreId" value="${point.id}"><input type="hidden" name="updatedAt" value="${site.updatedAt}"><button type="submit" class="button">${point.undo ? 'Return to the newer version and saves' : 'Restore app and saved data'}</button></form>
  </details>`;
}

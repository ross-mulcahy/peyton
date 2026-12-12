// Files the owner supplied for a ticket to read (a screenshot, an exported
// email, a sample document). When a ticket's pending approval only asks to
// read one such file, Peyton offers a one-click, read-only, single-file Allow
// on the To do list, in Updates and on the ticket. Shared by the browser and
// the server, which re-checks the file itself before saving anything.

// Anything beyond reading the file, or using it inside the project, keeps the
// normal approval flow.
const OTHER_EFFECTS =
  /\b(?:send|sends|sending|sent|e-?mail|publish|post|upload|share|sync|deploy|purchase|buy|pay|delete|remove|trash|move|rename|modify|edit|overwrite|write|change|replace|log ?in|sign ?in|credentials?|password)\b/i;
const READS =
  /\b(?:read|reads|reading|view|open|inspect|review|look at|parse|use|load|examine|compare|present|show)\b/i;
const MAX_PATH = 200;

/** The one file a permission request asks to read, or null when it asks for anything more. */
export function ownerFileRequest(request) {
  if (!request || typeof request.resource !== 'string' || !Array.isArray(request.actions)) return null;
  const path = request.resource.trim();
  // An absolute path to one named file: no folder, wildcard, ~, relative or hidden segment.
  if (path.length > MAX_PATH || !path.startsWith('/') || /[\0*?[\]{}]/.test(path)) return null;
  const parts = path.split('/').slice(1);
  if (!parts.length || parts.some(part => !part || part.startsWith('.'))) return null;
  const name = parts.at(-1);
  if (!/\.[A-Za-z0-9]{1,10}$/.test(name)) return null;
  const actions = request.actions.map(String);
  if (!actions.length || actions.some(action => OTHER_EFFECTS.test(action)) || !actions.some(a => READS.test(a)))
    return null;
  return { path, name };
}

/** The ticket's current one-click file request, or null. */
export function pendingOwnerFile(ticket) {
  const review = ticket?.decisionReviews?.at(-1);
  if (!review || review.status !== 'ready' || review.proposal?.action !== 'authorize') return null;
  const file = ownerFileRequest(review.proposal.permissionRequest);
  return file && { ...file, reviewId: review.id };
}

const escape = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

/** The one-click Allow button and what it covers, for the To do list and Updates. */
export function ownerFileMarkup(ticket, { primary = true } = {}) {
  const file = pendingOwnerFile(ticket);
  if (!file) return '';
  return `<div class="owner-file-allow"><button class="button${primary ? ' primary' : ''}" data-action="allow-owner-file" data-id="${escape(ticket.id)}">Allow Peyton to read ${escape(file.name)}</button><p class="hint">Read-only, this one file only: <code>${escape(file.path)}</code>. Not its folder or any other file. Saved on the ticket; you can revoke it in Project context.</p></div>`;
}

export function cloudInstructions(project, type, ticket) {
  if (!project.goalApi) return '';
  const focus =
    type === 'scope'
      ? 'Assign persistence and client concurrency tests to one independent ticket with an exact client contract. Integrate the client at the real UI. Include a meaningful end-to-end save and reload assertion in the final browser journey.'
      : ticket?.goalFinal
        ? 'Wait for successful writes before showing saved state. Prove a real save through reload in peyton.browser.json. Document the host API and Open app in Peyton. A standalone static server alone cannot run this app.'
        : 'Use this contract where relevant to your slice. Keep domain modules separate from persistence.';
  const storage = project.goalPersistent
    ? 'The hosted owner database is persistent. Peyton handles hosted sign-in using an HttpOnly cookie. The browser sends the cookie automatically. On 401 tell the owner to open the hosted app via Peyton. No manual credentials. Do not design login screens. Keep saved data backward compatible on updates. Local sessions reset when Peyton restarts.'
    : 'Anonymous demo workspaces expire after 7 days and local ones reset on host restart.';
  return `Peyton supplies a full-stack backend on the same origin during browser verification, local serving and any opted-in public deployment. You build the browser app and offline Node tests only. Do not write server, provider or deploy code. No network calls from workers. Only public, synthetic data and assets. Keep web/ under 512 KiB, use simple ASCII file paths. No secrets or personal data.
Persist app data through fetch('/api/state') with header X-Workspace on EVERY request: a private random 64-character lowercase hex string generated with crypto.getRandomValues(new Uint8Array(32)) once per browser and saved in localStorage. Never display or put it in a URL. GET returns JSON {revision:0,data:null} initially. PUT with Content-Type application/json and JSON body {revision:currentRevision,data:object} (24 KiB maximum entire request) returns {revision:nextRevision,data:object}. On 409 stale revision never silently overwrite, show a reload action. Handle network, capacity and size failures visibly. Keep app data on server, not in localStorage. ${storage} Test your client offline with injected fetch; Peyton supplies the actual HTTP service for browser checks. ${focus}`;
}

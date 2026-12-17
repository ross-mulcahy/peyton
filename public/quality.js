import { html } from './html.js';

export function qualityPanel(project, data, date, canCheck) {
  const report = data.quality?.find(q => q.projectId === project.id);
  const retest = data.qualityChecks?.find(q => q.projectId === project.id);
  const available = canCheck && project.isolation === 'ticket' && project.folderAccess?.mode === 'read-write';
  const rows = report?.rows ?? [];
  const captures = { ...report?.captures, previous: report?.history?.at(-1)?.captures?.native };
  const count = status => rows.filter(r => r.status === status).length;
  const group = (
    status,
    label
  ) => html`<details ${status === 'failed' && count(status) ? 'open' : ''}><summary>${label} · ${count(status)}</summary>
 <ul>${rows
   .filter(r => r.status === status)
   .map(r => {
     const link = report.links.find(l => l.caseId === r.id);
     return html`<li><strong>${r.title}</strong> · V${r.level} · ${r.source}${r.reproduced ? ' · reproduced twice' : ''}
  <p>${r.detail} ${r.previous && r.previous !== r.status ? 'Previously ' + r.previous + '.' : ''}</p>
  ${r.ticketId && html`<button type="button" class="button" data-action="ticket" data-id="${r.ticketId}">Review original feedback</button>`}
  ${link && html`<button type="button" class="button" data-action="ticket" data-id="${link.ticketId}">Open correction</button>`}</li>`;
   })}</ul></details>`;
  return html`<section><h2>Independent QA</h2>
 ${
   report &&
   html`<p>${report.domains.join(' · ') || 'General'} · ${date(report.at)} · Snapshot ${report.fingerprint.slice(0, 10)}</p>
 <p><strong>${count('failed')} failed · ${count('missing')} unverified · ${count('passed')} passed</strong></p>
 <p>${count('failed') || report.gaps?.length ? 'Corrections needed' : count('missing') ? 'Coverage incomplete' : 'Listed checks passed'} · ${[
   1, 2, 3
 ]
   .map(level => {
     const selected = rows.filter(r => r.level === level);
     return (
       'V' +
       level +
       ' ' +
       (selected.length ? selected.filter(r => r.status === 'passed').length + '/' + selected.length : 'unassessed')
     );
   })
   .join(' · ')}</p>
 <p class="hint">V1 checks logic with fixtures. V2 uses representative examples. V3 requires live evidence. A passing example covers only its listed observations.</p>
 ${report.projectUpdatedAt !== project.updatedAt && html`<p>Project settings changed. Run QA again.</p>`}
 ${group('failed', 'Findings')}${group('missing', 'Coverage gaps')}${group('passed', 'Checks passed')}
 ${
   Object.keys(report.captures).length > 0 &&
   html`<details><summary>Compare the public template</summary>
 ${[
   ['reference', 'Original template'],
   ['preview', 'Browser reconstruction using the client’s preview styles'],
   ['previous', 'Previous native demo'],
   ['native', 'Native app with the public template in its offline demo']
 ].map(
   ([key, title]) =>
     captures[key] &&
     html`<figure><figcaption>${title}</figcaption><img loading="lazy" width="100%" src="/api/projects/${project.id}/quality/${key}.png?v=${captures[key]}" alt="${title}"></figure>`
 )}
 </details>`
 }
 ${report.references.map(([title, url]) => html`<a href="${url}" target="_blank" rel="noreferrer">${title}</a> `)}
 ${retest && html`<p>Candidate retest · ${date(retest.at)} · ${retest.gaps.length ? retest.gaps.length + ' checks outstanding' : 'Required regressions passed'}</p>`}`
 }
 ${
   available
     ? html`<p>Run project checks in a disposable copy. QA uses applicable approved sample files and opens tickets for reproducible defects. Future integration checks repeat the suite.</p>
 <button type="button" class="button" data-action="check-quality" data-id="${project.id}">${report ? 'Retest project' : 'Run independent QA'}</button>`
     : html`<p class="hint">Enable isolated ticket copies, folder access and project-wide local integration checks to run QA.</p>`
 }
 </section>`;
}

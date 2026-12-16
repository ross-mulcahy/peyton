import { html } from './html.js';

// "What Peyton saw": screenshots that Peyton's own checks (native smoke, signed-app smoke, browser checks)
// saved with a run. A shared smoke suite can capture screens unrelated to the ticket.
// Promote only checks explicitly scoped to this ticket in the saved run context;
// keep general screenshots collapsed and previous revisions in run history.

export const CHECK_SCREENSHOT_RUNS = 3;
export const CHECK_SCREENSHOT_IMAGES = 12;

const isCheckImage = artifact =>
  artifact?.media === 'image' &&
  typeof artifact.path === 'string' &&
  artifact.path.startsWith('verification/') &&
  /\.(?:png|jpe?g|webp|gif)$/i.test(artifact.path);

/** Plain-language name and pass state for one saved check screenshot. */
export function checkScreenshotLabel(artifact, report) {
  const name = String(artifact.path).replace(/^verification\//, '');
  const native = report?.checks?.find(c => c.kind === 'native-smoke'),
    browser = report?.checks?.find(c => c.kind === 'browser-ui');
  const trace = report?.checks?.find(c => c.kind === 'desktop-interactions');
  const step = trace?.steps?.find(s => s.file === name);
  if (step)
    return { label: 'Desktop · ' + step.action + ' ' + step.target + ' → ' + step.expect, passed: trace.passed };
  if (name === 'native.png') return { label: 'App smoke test · final screen', passed: native?.passed };
  const extra = name.match(/^native-(.+)\.[a-z]+$/i);
  if (extra) return { label: `App smoke test · ${extra[1].replaceAll(/[-_]/g, ' ')}`, passed: native?.passed };
  const shot = name.match(/^browser-(.+)-(\d+)\.png$/);
  if (shot) {
    const viewport = browser?.viewports?.find(v => v.name === shot[1]);
    return {
      label: `Browser check · ${shot[1]} · screenshot ${shot[2]}`,
      passed: viewport ? viewport.passed : browser?.passed
    };
  }
  return { label: name, passed: undefined };
}

/** The build the checks ran against, when the app reported one. */
export function checkBuild(report) {
  const native = report?.checks?.find(c => c.kind === 'native-smoke');
  if (native?.nativeBuild && native?.nativeVersion)
    return `Version ${native.nativeVersion} (build ${native.nativeBuild})`;
  if (native?.nativeBuild) return `Build ${native.nativeBuild}`;
  if (native?.nativeVersion) return `Version ${native.nativeVersion}`;
  return '';
}

// Use the profile saved when the check ran, never today's mutable project settings.
// A ticket association on a run only says why the shared suite was launched.
const scopedToTicket = (run, ticket) => {
  const scope = run.context?.project?.testProfile?.ticketIds;
  return (
    Array.isArray(scope) &&
    scope.length === 1 &&
    scope[0] === ticket.id &&
    run.context?.ticket?.id === ticket.id &&
    run.context?.ticket?.revision === ticket.revision
  );
};

/** Current-revision check screenshots, explicitly scoped ones first, with shared bounds. */
export function checkScreenshotGroups(ticket, runs) {
  const withImages = runs
    .filter(
      run =>
        run.ticketId === ticket.id &&
        run.type === 'verification' &&
        run.provider === 'local' &&
        !run.deletedAt &&
        run.report &&
        run.artifacts?.some(isCheckImage)
    )
    .toSorted((a, b) => String(b.endedAt || b.startedAt).localeCompare(String(a.endedAt || a.startedAt)));
  const current = withImages.filter(
    run => Number.isSafeInteger(ticket.revision) && ticket.revision > 0 && run.revision === ticket.revision
  );
  const scoped = current.filter(run => scopedToTicket(run, ticket));
  const general = current.filter(run => !scopedToTicket(run, ticket));
  let left = CHECK_SCREENSHOT_IMAGES;
  const groups = [];
  for (const run of [...scoped, ...general].slice(0, CHECK_SCREENSHOT_RUNS)) {
    if (left <= 0) break;
    const images = run.artifacts
      .filter(isCheckImage)
      .slice(0, left)
      .map(artifact => ({ artifact, ...checkScreenshotLabel(artifact, run.report) }));
    left -= images.length;
    groups.push({
      run,
      scope: scopedToTicket(run, ticket) ? 'ticket' : 'general',
      build: checkBuild(run.report),
      passed: run.report.passed === true,
      images
    });
  }
  return { groups, older: withImages.length - groups.length };
}

export function checkScreenshotsMarkup(ticket, runs, { date }) {
  const { groups, older } = checkScreenshotGroups(ticket, runs);
  if (!groups.length && !older) return '';
  const scoped = groups.filter(group => group.scope === 'ticket');
  const general = groups.filter(group => group.scope === 'general');
  const status = passed => (passed === true ? 'Passed' : passed === false ? 'Failed' : '');
  const gallery = (selected, shared = false) =>
    html`${selected.map(
      ({ run, build, passed, images }) =>
        html`<h3 class="check-screenshots-run">
            <span class="badge ${passed ? '' : 'neutral'}">${shared ? 'General checks' : 'Checks'} ${passed ? 'passed' : 'failed'}</span>
            ${[run.phaseName ? `After ${run.phaseName}` : 'Checks', build, date(run.endedAt || run.startedAt)]
              .filter(Boolean)
              .join(' · ')}
          </h3>
          <div class="screenshot-grid">
            ${images.map(({ artifact, label, passed: shotPassed }) => {
              const url = `/api/runs/${run.id}/artifacts/${artifact.id}/image`;
              return html`<figure>
                <a href="${url}" target="_blank" rel="noopener"><img loading="lazy" src="${url}" alt="${label}" /></a>
                <figcaption>
                  <strong>${label}</strong>${status(shotPassed) ? html`<p class="hint">${status(shotPassed)}</p>` : ''}
                </figcaption>
              </figure>`;
            })}
          </div>`
    )}`;
  return html`<section class="check-screenshots" aria-labelledby="check-screenshots-${ticket.id}">
    <h2 id="check-screenshots-${ticket.id}">What Peyton saw</h2>
    ${
      scoped.length
        ? html`<p class="hint">Screenshots from checks configured only for this ticket and revision, newest first. Passing checks alone does not establish acceptance. Select an image to open it full size.</p>${gallery(scoped)}`
        : html`<p class="hint">No ticket-specific screenshots are recorded for this revision. General app screenshots do not show whether this ticket's acceptance criteria were met.</p>`
    }
    ${
      general.length > 0 &&
      html`<details>
        <summary>General app check screenshots (${general.reduce((sum, group) => sum + group.images.length, 0)})</summary>
        <p class="hint">These screenshots came from shared app checks. They are not tied to this ticket's acceptance criteria and may show other parts of the app.</p>
        ${gallery(general, true)}
      </details>`
    }
    ${
      older > 0 &&
      html`<p class="hint">${older} earlier check run${older === 1 ? '' : 's'} with screenshots, including previous revisions, ${older === 1 ? 'is' : 'are'} in Run history.</p>`
    }
  </section>`.toString();
}

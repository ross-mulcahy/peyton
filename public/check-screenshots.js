import { html } from './html.js';

// "What Peyton saw": screenshots that Peyton's own checks (native smoke, signed-app smoke, browser checks)
// saved with a run, shown on the ticket so the owner can see the app without opening run history.
// The images are the run's own saved evidence: they are bounded by the run's evidence limit and go with the run.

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

/** Check runs with screenshots for one ticket, newest first, capped to a few runs and images. */
export function checkScreenshotGroups(ticketId, runs) {
  const withImages = runs
    .filter(run => run.ticketId === ticketId && !run.deletedAt && run.report && run.artifacts?.some(isCheckImage))
    .toSorted((a, b) => String(b.endedAt || b.startedAt).localeCompare(String(a.endedAt || a.startedAt)));
  let left = CHECK_SCREENSHOT_IMAGES;
  const groups = [];
  for (const run of withImages.slice(0, CHECK_SCREENSHOT_RUNS)) {
    if (left <= 0) break;
    const images = run.artifacts
      .filter(isCheckImage)
      .slice(0, left)
      .map(artifact => ({ artifact, ...checkScreenshotLabel(artifact, run.report) }));
    left -= images.length;
    groups.push({ run, build: checkBuild(run.report), passed: run.report.passed === true, images });
  }
  return { groups, older: withImages.length - groups.length };
}

export function checkScreenshotsMarkup(ticket, runs, { date }) {
  const { groups, older } = checkScreenshotGroups(ticket.id, runs);
  if (!groups.length) return '';
  const status = passed => (passed === true ? 'Passed' : passed === false ? 'Failed' : '');
  return html`<section class="check-screenshots" aria-labelledby="check-screenshots-${ticket.id}">
    <h2 id="check-screenshots-${ticket.id}">What Peyton saw</h2>
    <p class="hint">Screenshots from Peyton's own checks of the app, newest first. Select one to open it full size.</p>
    ${groups.map(
      ({ run, build, passed, images }) =>
        html`<h3 class="check-screenshots-run">
            <span class="badge ${passed ? '' : 'neutral'}">${passed ? 'Checks passed' : 'Checks failed'}</span>
            ${[run.phaseName ? `After ${run.phaseName}` : 'Checks', build, date(run.endedAt || run.startedAt)]
              .filter(Boolean)
              .join(' · ')}
          </h3>
          <div class="screenshot-grid">
            ${images.map(({ artifact, label, passed: shotPassed }) => {
              const url = `/api/runs/${run.id}/artifacts/${artifact.id}/image`;
              return html`<figure>
                <a href="${url}" target="_blank" rel="noopener"
                  ><img loading="lazy" src="${url}" alt="${label}"
                /></a>
                <figcaption>
                  <strong>${label}</strong>${status(shotPassed) ? html`<p class="hint">${status(shotPassed)}</p>` : ''}
                </figcaption>
              </figure>`;
            })}
          </div>`
    )}
    ${
      older > 0
        ? html`<p class="hint">
          ${older} earlier check run${older === 1 ? '' : 's'} with screenshots ${older === 1 ? 'is' : 'are'} in Run
          history.
        </p>`
        : ''
    }
  </section>`.toString();
}

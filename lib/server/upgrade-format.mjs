import { isDeepStrictEqual as equal } from 'node:util';

// Keep input and stored title separate. Only accept capitalization of
// the first letter or a prefix retaining at least the eight-character
// random part of the long probe. The previous app must still agree.
function titleTrial(trial, expected = undefined) {
  const steps = [];
  return {
    steps,
    changed: () => steps.some(step => step?.stored !== undefined && step.input !== step.stored),
    supply(action) {
      if (!expected || action.kind !== 'add') return action;
      return { ...action, supplied: expected[steps.length].input };
    },
    watch(edit) {
      if (edit.kind !== 'add') {
        // A dismissed remove prompt is followed by an add, but does
        // not contribute a saved value of its own.
        if (!trial.cancel) steps.push(null);
        return;
      }
      const step = { input: edit.after };
      steps.push(step);
      edit.checkTitle = (stored, source, field) => {
        const { input } = step;
        if (
          typeof stored !== 'string' ||
          typeof input !== 'string' ||
          !input ||
          !stored.trim() ||
          Object.hasOwn(step, 'stored')
        )
          return false;
        const capitalized = input[0].toUpperCase() + input.slice(1);
        if (![input, capitalized].some(title => title === stored || (stored.length >= 8 && title.startsWith(stored))))
          return false;
        Object.assign(step, { stored, source, field });
        return true;
      };
    },
    saved(values) {
      // The display observer trims text. Compare the exact untrimmed
      // stored values separately, including a limit landing on a space.
      return values.map((value, i) => steps[i]?.stored?.trim() ?? value);
    }
  };
}

// Replay only sessions that reformatted a title. The old release must
// independently pass the same structural, commit and reopening checks.
// The comparison stays inside these disposable trials.
export async function compareAddFormat(trial, run, replay) {
  if (!trial.cancel && trial.action.kind !== 'add' && !trial.sequence?.some(action => action.kind === 'add'))
    return run(trial);
  const candidate = titleTrial(trial);
  let compared;
  async function compare(refusal = {}) {
    const format = titleTrial(trial, candidate.steps);
    const passed = await replay({
      ...trial,
      ...refusal,
      format,
      confirmRefusal: () => false,
      onUnused: undefined,
      onConfirm: undefined
    });
    return passed === true && equal(candidate.steps, format.steps);
  }
  const passed = await run({
    ...trial,
    format: candidate,
    confirmRefusal(action, notice, inputs, sequence) {
      if (!candidate.changed()) return trial.confirmRefusal(action, notice, inputs, sequence);
      // The final add can be refused after earlier titles were formatted.
      // Check those earlier saves as part of the same refusal replay.
      compared = compare({ action, notice, inputs, sequence });
      return compared;
    }
  });
  if (!passed || !candidate.changed()) return passed;
  return compared ?? compare();
}

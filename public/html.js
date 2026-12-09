// Small render helpers for views built as HTML strings.
//
// html`...` escapes every interpolated value unless it is itself html`...` or
// raw(...). Arrays are joined, and null, undefined and false render nothing, so
// conditionals and lists need no manual escaping or .join(''). The result is a
// SafeHtml whose toString() is the markup, ready for innerHTML.
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => entities[char]);

export class SafeHtml {
  /** @param {string} markup */
  constructor(markup) {
    this.markup = markup;
  }
  toString() {
    return this.markup;
  }
}
/** Trusted markup, inserted as is. Only for constant strings or other views' output. */
export const raw = markup => new SafeHtml(String(markup));

const render = value =>
  value instanceof SafeHtml
    ? value.markup
    : Array.isArray(value)
      ? value.map(render).join('')
      : value === null || value === undefined || value === false
        ? ''
        : escapeHtml(value);

/**
 * @param {TemplateStringsArray} strings
 * @param {...any} values
 */
export function html(strings, ...values) {
  let markup = strings[0];
  for (let index = 0; index < values.length; index++) markup += render(values[index]) + strings[index + 1];
  return new SafeHtml(markup);
}

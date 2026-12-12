// Acceptance criteria about something the user sees in the OS (a prompt, a
// dialog, focus, a notification, how real content renders) that would pass on
// configuration or a synthetic stand-in alone. Peyton once accepted a Keychain
// ticket because `codesign -d -r-` matched, while the real prompt still showed.
// Shared by the server (ticket guidance) and the browser (ticket notice). Pure,
// no DOM. Deterministic word lists: a hint for the owner, never a gate.

const OS_VISIBLE =
  /\b(?:prompts?|dialogs?|alerts?|sheets?|focus(?:es|ed)?|notifications?|banners?|menu ?bar|dock|on[- ]screen|renders?|rendering|rendered|displays?|displayed|visible|appears?|pops? up|asks? (?:the user|for permission)|permission (?:request|prompt)|real (?:emails?|messages?|content|data|accounts?))\b/i;
const INDIRECT =
  /\b(?:codesign|entitlements?|info\.plist|plists?|designated requirement|requirement string|config(?:ured|uration)?|defaults (?:read|write)|mocks?|mocked|stubs?|stubbed|fakes?|synthetic|fixtures?|stand-?ins?|simulat(?:e|ed|ion|or)|dry[- ]run|headless|unit tests?)\b/i;
const DIRECT =
  /\b(?:screenshots?|screen recordings?|record(?:ing)? the screen|observ(?:e|es|ed|ing)|watch(?:es|ed)?|manually|by hand|the owner (?:confirms|checks|sees)|live confirmation|real run|launch(?:es|ed)? the (?:real|built|signed) app|negative control|without the (?:fix|change)|before and after|fails? (?:on|against) the (?:old|unfixed))\b/i;

/** Splits acceptance text into criteria: numbered or bulleted lines, else sentences. */
export function criteriaOf(acceptance) {
  const lines = String(acceptance ?? '')
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean);
  return lines.map((text, index) => {
    const label = text.match(/^(AC\s*\d+|\d+[.)])/i)?.[1]?.replace(/[.)]$/, '') ?? '';
    return {
      label: label ? (/^\d/.test(label) ? `AC${label}` : label.replace(/\s+/g, '').toUpperCase()) : `line ${index + 1}`,
      text
    };
  });
}

/**
 * Criteria that concern OS-visible behaviour, mention configuration or a
 * stand-in, and name no direct observation or negative control.
 * @param {{ acceptance?: string } | null | undefined} ticket
 * @returns {{ label: string, text: string, visible: string, indirect: string }[]}
 */
export function indirectEvidence(ticket) {
  return criteriaOf(ticket?.acceptance)
    .map(criterion => ({
      ...criterion,
      visible: criterion.text.match(OS_VISIBLE)?.[0] ?? '',
      indirect: criterion.text.match(INDIRECT)?.[0] ?? '',
      direct: DIRECT.test(criterion.text)
    }))
    .filter(c => c.visible && c.indirect && !c.direct)
    .map(({ direct, ...c }) => c);
}

/** One sentence for the owner. */
export function indirectEvidenceText(gaps) {
  if (!gaps.length) return '';
  const first = gaps[0];
  return `${gaps.map(g => g.label).join(', ')} ${gaps.length === 1 ? 'is' : 'are'} about something you see on screen (“${first.visible}”) but would pass on configuration or a stand-in (“${first.indirect}”) alone. Add a direct observation of the real behaviour, and a negative control that shows it fails without the change.`;
}

// Acceptance pinned to an exact code or value that nobody has observed. A
// supervisor once wrote "fails with errSecInteractionNotAllowed" from memory;
// the real refusal was errSecAuthFailed, and fixing the criterion cost a build,
// a review, a revision and the owner's approval. A property ("reads fail
// without prompting") survives a wrong guess; an exact value does not. Only
// failure-type criteria are checked, so budgets and sizes are left alone.
const FAILURE_CONTEXT =
  /\b(?:errors?|fail(?:s|ed|ure|ures|ing)?|refus(?:e|es|ed|al)|reject(?:s|ed|ion)?|den(?:y|ies|ied)|returns?|returned|status|exit(?:s|ed)?|codes?|throws?|raises?|OSStatus|errno)\b/i;
const ERROR_IDENTIFIER = /\b(?:k?[Ee]rr[A-Z][A-Za-z0-9]+|[A-Z][A-Za-z]*Error[A-Z][A-Za-z0-9]*)\b/g;
const ERRNO =
  /\bE(?:ACCES|PERM|NOENT|EXIST|AGAIN|BUSY|CONNREFUSED|CONNRESET|TIMEDOUT|PIPE|ISDIR|NOTDIR|INVAL|ADDRINUSE|MFILE|NOSPC|ROFS|HOSTUNREACH|NETUNREACH|NOTEMPTY|NOTSUP|WOULDBLOCK)\b/g;
const SCREAMING = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const SCREAMING_FAILURE = /ERR|FAIL|DENIED|INVALID|BUSY|TIMEOUT|TIMED_OUT|NOT_FOUND|REFUSED|LOCKED|ABORT|REJECT/;
const NEGATIVE_CODE = /(?<![\w.-])-\d{2,}\b/g;
const HEX_CODE = /\b0x[0-9a-f]{2,}\b/gi;
const NAMED_NUMBER = /\b(?:code|status|errno|OSStatus|exit code|exits? with)\s*[:=#]?\s*(-?[1-9]\d*)\b/gi;

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The exact codes and values a criterion names, in order, without duplicates. */
export function exactValuesIn(text) {
  const source = String(text ?? '');
  if (!FAILURE_CONTEXT.test(source)) return [];
  /** @type {{ at: number, value: string }[]} */
  const found = [];
  const add = (/** @type {RegExp} */ pattern, keep = (/** @type {string} */ _value) => true) => {
    for (const m of source.matchAll(pattern)) {
      const value = m[1] ?? m[0];
      if (keep(value)) found.push({ at: (m.index ?? 0) + m[0].lastIndexOf(value), value });
    }
  };
  add(ERROR_IDENTIFIER);
  add(ERRNO);
  add(SCREAMING, value => SCREAMING_FAILURE.test(value));
  add(NEGATIVE_CODE);
  add(HEX_CODE);
  add(NAMED_NUMBER);
  found.sort((a, b) => a.at - b.at);
  return [...new Set(found.map(f => f.value))];
}

/** True when the value appears, as a whole token, in text Peyton or the owner actually observed. */
const observedIn = (value, observed) =>
  new RegExp(`(?<![\\w-])${escapeRegExp(value)}(?![\\w])`, /^-?\d+$/.test(value) ? '' : 'i').test(observed);

/**
 * Text that records what someone saw: the owner's notes, answers and feedback, and Peyton's run output
 * (worker summaries and evidence, reviewer evidence, check errors and logs). Requirements and acceptance
 * are not observations, so they never back a value.
 * @param {any} ticket
 * @param {any[]} [runs] any runs; only this ticket's are read
 */
export function observedText(ticket, runs = []) {
  const parts = [];
  for (const note of ticket?.notes ?? []) parts.push(note?.text);
  for (const q of ticket?.questions ?? []) parts.push(q?.answer);
  for (const review of ticket?.reviews ?? []) parts.push(review?.feedback);
  for (const run of runs ?? []) {
    if (!run || run.ticketId !== ticket?.id) continue;
    parts.push(run.error, run.result?.summary);
    for (const c of run.result?.evidence?.criteria ?? []) parts.push(c?.evidence);
    for (const c of run.review?.criteria ?? []) parts.push(c?.evidence);
    for (const f of run.review?.findings ?? []) parts.push(f?.issue, f?.evidence);
    for (const c of run.report?.checks ?? []) parts.push(c?.error, c?.logTail);
  }
  return parts.filter(p => typeof p === 'string' && p).join('\n');
}

/**
 * Criteria that pin a failure to an exact code or value that no note, answer or run output shows.
 * @param {{ acceptance?: string } | null | undefined} ticket
 * @param {string} [observed] from observedText
 * @returns {{ label: string, text: string, values: string[] }[]}
 */
export function unobservedValues(ticket, observed = '') {
  return criteriaOf(ticket?.acceptance)
    .map(criterion => ({
      ...criterion,
      values: exactValuesIn(criterion.text).filter(value => !observedIn(value, observed))
    }))
    .filter(c => c.values.length);
}

/** One sentence for the owner. */
export function unobservedValuesText(pins) {
  if (!pins.length) return '';
  const values = [...new Set(pins.flatMap(p => p.values))].slice(0, 3);
  return `${pins.map(p => p.label).join(', ')} ${pins.length === 1 ? 'expects' : 'expect'} an exact value (${values.map(v => `“${v}”`).join(', ')}) that no run, note or answer on this ticket has shown. If it is a guess and the real value differs, correct work gets sent back. State the property instead (for example “reads fail without prompting”), unless you chose this value on purpose.`;
}

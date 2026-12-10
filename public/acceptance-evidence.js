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

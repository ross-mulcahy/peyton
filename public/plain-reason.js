// Queue and worker reasons in the owner's words. Pure, shared by the UI and the server.
// First match wins.
// `owner` is who has to act: 'you' (the owner) or 'peyton'.
/** @type {Array<[RegExp, 'you' | 'peyton', (rest: string) => string]>} */
const reasons = [
  [
    /^Blocked on Peyton: app-owned verification failed/,
    'you',
    () =>
      'Peyton’s own checks failed, and running them again won’t help until the code or the ticket changes. Open the last check to see which step failed, or ask Peyton for guidance.'
  ],
  [
    /^Peyton could not run its own checks for this ticket:\s*/,
    'you',
    rest =>
      `Peyton tried to run its own checks for this ticket but couldn’t: ${rest.trim()} Fix that, then resume the ticket.`
  ],
  [
    /^Blocked on Peyton:\s*/,
    'you',
    rest =>
      `The worker stopped because it says it can’t do the next step itself: ${rest.trim()} Resume the ticket to let Peyton run its own checks, or ask Peyton for guidance.`
  ],
  [/^Peyton restarted\./, 'you', () => 'Peyton restarted before this ticket’s turn. Resume it to put it back in line.'],
  [
    /^The ticket plan or project context changed/,
    'you',
    () => 'The ticket or its project settings changed after it was queued. Check the change, then resume.'
  ],
  [/^Project autopilot stopped/, 'you', () => 'Project autopilot was stopped. Start autopilot again to continue.'],
  [
    /decision review needs approval/,
    'you',
    () => 'Peyton suggests a change to this ticket. Approve or reject it under Questions & decisions.'
  ],
  [
    /^Answer the ticket’s questions/,
    'you',
    () => 'Peyton has questions for you on this ticket. Answer them to continue.'
  ],
  [/^Run cancelled/, 'you', () => 'The last run was cancelled before it finished. Check what it changed, then resume.'],
  [
    /^Run failed or interrupted/,
    'you',
    () =>
      'The last run stopped before it finished (it failed, hit the time limit, or Peyton closed). Check its output, then resume.'
  ],
  [
    /^The next phase is manual/,
    'you',
    () => 'The next step is yours to do by hand. Do it, record what you did, then resume.'
  ],
  [/in Trash/, 'you', () => 'This ticket or its project is in Trash. Restore it to continue.'],
  [/^Paused by you/, 'you', () => 'You paused this ticket. Resume it when you’re ready.'],
  [
    /^Repeated blocker/,
    'you',
    () => 'The same problem keeps coming back. Add new evidence or a decision before continuing.'
  ]
];

/** A raw queue or worker reason turned into a plain sentence and who acts on it. */
export function plainReason(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { owner: 'you', text: '', raw: '' };
  for (const [pattern, owner, say] of reasons) {
    const match = pattern.exec(text);
    if (match) return { owner, text: say(text.slice(match.index + match[0].length)), raw: text };
  }
  return { owner: 'you', text: `Peyton stopped this ticket. It said: ${text}`, raw: text };
}

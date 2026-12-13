import { randomUUID } from 'node:crypto';
export function attachmentGrant(project, ticket) {
  return {
    id: randomUUID(), projectId: project.id, projectPath: project.path,
    sourceTicketId: ticket.id, capability: 'authenticated-testing',
    resource: 'Peyton Mail · one owner-selected [Peyton test] Gmail message',
    actions: [
      'Read attachment metadata for the one already-read message Test Owner selects.',
      'Use Save As in Peyton Mail to save one attachment within the 25 MB limit to a location Test Owner chooses inside this ticket’s project folder.'
    ],
    limits: 'Use Peyton Mail 0.7.1, build 104, from this ticket’s project folder. Test Owner performs Google sign-in in the app. Preserve read flags, labels and stars. Exclude sending, deletion, mail modification and unrelated messages. Keep credentials and message and attachment contents out of prompts, logs and reports. Retain only whether the file appeared and the app build. If the signed-in test adapter is unavailable, Peyton should record Test Owner’s observation from build 104.',
    status: 'approved', approvedBy: 'owner', approvedAt: new Date().toISOString()
  };
}

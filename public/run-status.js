export function providerIssue(run) {
  if (!['running', 'failed', 'cancelled', 'interrupted'].includes(run.status)) return null;
  const events = run.events ?? [];
  const index = events.findLastIndex(event => event.type === 'error');
  if (index < 0) return null;
  if (
    events
      .slice(index + 1)
      .some(event =>
        [
          'agent_message',
          'command_execution',
          'file_change',
          'usage',
          'todo_list',
          'web_search',
          'mcp_tool_call'
        ].includes(event.type)
      )
  )
    return null;
  const event = events[index];
  return {
    text: event.text,
    at: event.at,
    capacity: /at capacity|overloaded|capacity exceeded|server is busy/i.test(event.text)
  };
}

export function duration(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
}

const secondsSince = (then, now) =>
  Number.isFinite(Date.parse(then)) ? Math.max(0, (now - Date.parse(then)) / 1000) : 0;
const activityTypes = [
  'agent_message',
  'command_execution',
  'file_change',
  'web_search',
  'mcp_tool_call',
  'request',
  'usage',
  'error',
  'test_command',
  'browser_step'
];
export function activityLabel(event) {
  const failed =
    ['failed', 'declined'].includes(event.status) ||
    (event.type === 'command_execution' && Number.isInteger(event.exitCode) && event.exitCode !== 0);
  if (failed) return 'Action failed';
  const active = event.status === 'in_progress';
  return (
    {
      command_execution: active ? 'Running command' : 'Command finished',
      file_change: 'File changes reported',
      web_search: active ? 'Searching the web' : 'Search finished',
      mcp_tool_call: active ? 'Running tool' : 'Tool finished',
      agent_message: 'Worker update',
      request: 'Request sent',
      usage: 'Response received',
      error: 'Provider message'
    }[event.type] ?? 'Worker activity'
  );
}

export function runProgress(run, now = Date.now(), ticket = null) {
  const events = run.events ?? [];
  const last = events.at(-1);
  const end = run.status === 'running' ? now : Date.parse(run.endedAt) || now;
  const idleSeconds = secondsSince(last?.at ?? run.startedAt, now);
  const issue = providerIssue(run);
  const quiet = run.status === 'running' && !issue && idleSeconds >= 60;
  const needsInput = run.result?.outcome === 'needs_input' || run.result?.questions?.length > 0;
  const phase = ticket?.phases?.find(phase => phase.id === run.phaseId);
  const questions = ticket?.questions?.filter(question => question.runId === run.id) ?? [];
  const answered = questions.length > 0 && questions.every(question => question.answer);
  const resolved = needsInput && phase?.status === 'completed';
  const status =
    run.status === 'succeeded' && run.result?.outcome === 'blocked'
      ? 'Blocked — phase pending'
      : run.status === 'running'
        ? issue
          ? 'Waiting for provider'
          : quiet
            ? 'No recent activity'
            : 'Working'
        : run.status === 'succeeded' && run.type === 'decision'
          ? 'Assessment ready'
          : run.status === 'succeeded'
            ? needsInput && !resolved
              ? answered
                ? 'Answers saved'
                : 'Needs your answer'
              : run.type === 'scope'
                ? 'Draft plan ready'
                : phase?.status === 'completed' && run.revision === ticket?.revision
                  ? 'Phase complete'
                  : run.type === 'verification'
                    ? 'Checks finished — phase pending'
                    : 'Run finished — phase pending'
            : ({ cancelled: 'Cancelled', failed: 'Run failed', interrupted: 'Interrupted' }[run.status] ?? run.status);
  // Collapse lifecycle updates for the same action, preserving distinct repeated commands.
  const timeline = [];
  for (const event of events) {
    if (!activityTypes.includes(event.type)) continue;
    const previous = event.itemId ? timeline.findIndex(entry => entry.itemId === event.itemId) : -1;
    if (previous >= 0) timeline.splice(previous, 1);
    timeline.push(event);
  }
  const latest = timeline.at(-1);
  const plan =
    events.findLast(event => event.type === 'todo_list' && Array.isArray(event.items))?.items ?? run.plan ?? [];
  return {
    status,
    quiet,
    issue,
    resolvedEvidence: resolved ? phase.evidence : null,
    elapsed: duration(secondsSince(run.startedAt, end)),
    lastActivity: last ? `${duration(idleSeconds)} ago` : 'No worker update yet',
    lastAt: last?.at,
    current: latest,
    timeline: timeline.slice(-6),
    plan,
    nextStep: plan.find(step => !step.completed)?.text ?? null
  };
}

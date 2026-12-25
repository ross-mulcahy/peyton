import { diagnosticReason } from '../diagnostics.mjs';

// Wraps store.put and store.atomic so state changes are written to diagnostics.
// Entries made inside an atomic block are logged only after it commits.
export function instrumentStore(store, diagnostics, requestContext) {
  let diagnosticBatch = null;
  const recordDiagnostic = (event, fields) => {
    const entry = [event, { requestId: requestContext.getStore()?.requestId, ...fields }];
    if (diagnosticBatch) diagnosticBatch.push(entry);
    else diagnostics.log(...entry);
  };
  const originalPut = store.put,
    originalAtomic = store.atomic,
    originalAppendRunEvent = store.appendRunEvent;
  // Logs run activity when a run starts reporting, after a quiet spell of more
  // than 10 seconds, or when the worker sends a message.
  store.appendRunEvent = (runId, event) => {
    const previous = store.runEvents(runId, { limit: 1 })[0];
    const result = originalAppendRunEvent(runId, event);
    if (
      previous?.at !== event.at &&
      (!previous || Date.parse(event.at) - Date.parse(previous.at) > 10000 || event.type === 'agent_message')
    ) {
      let run = null;
      try {
        run = store.get('runs', runId, { includeDeleted: true });
      } catch {}
      recordDiagnostic('run.activity', {
        runId,
        ticketId: run?.ticketId,
        provider: run?.provider,
        eventCount: store.runEventCount(runId)
      });
    }
    return result;
  };
  store.put = (table, value) => {
    let before;
    try {
      before = store.get(table, value.id, { includeDeleted: true });
    } catch {}
    const result = originalPut(table, value);
    if (['tickets', 'runs', 'queue', 'projects', 'captures', 'workspace_policies', 'local_settings'].includes(table)) {
      const signature = v =>
        JSON.stringify([
          v?.status,
          v?.condition,
          v?.revision,
          v?.changeVersion,
          v?.decisionReviews?.at(-1)?.status,
          v?.questions?.map(q => Boolean(q.answer)),
          v?.approval?.at,
          v?.paused,
          v?.providers,
          v?.reason,
          v?.path,
          v?.updatedAt
        ]);
      if (signature(before) !== signature(value))
        recordDiagnostic('state.changed', {
          table,
          recordId: value.id,
          projectId: value.projectId,
          ticketId: value.ticketId,
          runId: table === 'runs' ? value.id : undefined,
          phaseId: value.phaseId,
          queueId: table === 'queue' ? value.id : undefined,
          reviewId: value.decisionReviews?.at(-1)?.id,
          status: value.status,
          revision: value.revision,
          changeVersion: value.changeVersion,
          provider: value.provider,
          type: value.type,
          workspace: value.workspace,
          action: value.decisionReviews?.at(-1)?.proposal?.action,
          decisionStatus: value.decisionReviews?.at(-1)?.status,
          outcome: value.result?.outcome,
          questionCount: value.questions?.length,
          answeredCount: value.questions?.filter(q => q.answer).length,
          allowEdits: value.allowEdits,
          reasonCode: value.reason || value.error ? diagnosticReason(value.reason || value.error) : undefined
        });
    }
    return result;
  };
  store.atomic = fn => {
    const parent = diagnosticBatch;
    let batch;
    try {
      const result = originalAtomic(() => {
        diagnosticBatch = [];
        const value = fn();
        batch = diagnosticBatch;
        return value;
      });
      if (parent) parent.push(...batch);
      else for (const entry of batch) diagnostics.log(...entry);
      return result;
    } finally {
      diagnosticBatch = parent;
    }
  };
}

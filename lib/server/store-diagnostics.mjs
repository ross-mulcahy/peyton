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
    originalAtomic = store.atomic;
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
      if (
        table === 'runs' &&
        value.events?.length &&
        before?.events?.at(-1)?.at !== value.events.at(-1)?.at &&
        (!before?.events?.length ||
          Date.parse(value.events.at(-1).at) - Date.parse(before.events.at(-1).at) > 10000 ||
          value.events.at(-1).type === 'agent_message')
      )
        recordDiagnostic('run.activity', {
          runId: value.id,
          ticketId: value.ticketId,
          provider: value.provider,
          eventCount: value.events.length
        });
    }
    return result;
  };
  store.atomic = fn => {
    let batch;
    try {
      const result = originalAtomic(() => {
        diagnosticBatch = [];
        const value = fn();
        batch = diagnosticBatch;
        return value;
      });
      diagnosticBatch = null;
      for (const entry of batch) diagnostics.log(...entry);
      return result;
    } finally {
      diagnosticBatch = null;
    }
  };
}

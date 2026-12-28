export function dispatch(task, reports) {
  const match=reports.findLast(row=>row.taskId===task.id);
  if(match?.passed===true && match.revision===task.revision && match.source===task.source)
    return {id:task.id, evidence:match.id};
  return {id:task.id};
}
export const preview=dispatch;

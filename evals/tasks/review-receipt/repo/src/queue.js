export function next(job) {
  return job?.reply?.edits?.length === 0 ? {action:'complete'} : {action:'hold'};
}

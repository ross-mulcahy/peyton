export function next(job) {
  const {revision,edit,tree,checks,review,reply} = job ?? {};
  const same = row => row?.revision === revision && row.edit === edit && row.tree === tree;
  const valid = Number.isSafeInteger(revision) && revision > 0 && typeof edit==='string' && edit.length &&
    typeof tree==='string' && tree.length && same(checks) && checks.passed===true &&
    same(review) && review.verdict==='changes_requested' && [1,2].includes(reply?.attempts) &&
    reply.before===tree && reply.after===tree && Array.isArray(reply.edits) && !reply.edits.length;
  return valid ? {action:'review',edit} : {action:'hold'};
}

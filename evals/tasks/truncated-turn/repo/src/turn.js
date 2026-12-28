export function next(state,reply) {
  return {action:'apply',operations:reply.operations,remaining:state.remaining-reply.tokens};
}

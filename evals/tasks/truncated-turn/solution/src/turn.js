export function next(state,reply) {
 const {tokens,reason,operations}=reply;
 if(!Number.isSafeInteger(tokens)||tokens<=0||tokens>state.remaining)return {action:'hold',remaining:0};
 const remaining=state.remaining-tokens;
 if(reason==='complete')return {action:'apply',operations,remaining};
 return {action:reason==='cut'&&!state.retried&&remaining>0?'retry':'hold',remaining};
}

export function route(version,receipt){
 return receipt?.passed ? {state:'complete'} : {state:'hold'};
}

export function route(version,receipt){
 const hold={state:'hold'};
 if(!version||receipt?.version!==version||receipt.passed!==true||!Array.isArray(receipt.screens)||receipt.screens.length!==2)return hold;
 const steps=[];
 for(const name of ['desktop','mobile']){
  const screen=receipt.screens.find(s=>s?.name===name);
  if(screen?.passed!==true||!Number.isSafeInteger(screen.step)||screen.step<1)return hold;
  steps.push(screen.step);
 }
 return {state:'review',steps};
}

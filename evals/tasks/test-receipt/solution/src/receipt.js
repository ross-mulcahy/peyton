const command='node --test';
const seen=(rows,wrapper=false)=>Array.isArray(rows)&&rows.some(r=>r?.exitCode===0&&(r.command===command||(wrapper&&r.command==="/bin/zsh -lc 'node --test'")));
export function receipt(build,check){
 if(typeof build?.tree!=='string'||!build.tree||build.tree!==check?.tree||check.passed!==true||build.truncated===true)return null;
 if(!seen(build.reported)||!seen(build.recorded,true))return null;
 const n=check.count;
 const result={command,exitCode:0};
 if(Number.isSafeInteger(n)&&n>0&&build.counts?.passed===n&&build.counts.failed===0)result.counts={passed:n,failed:0};
 return result;
}

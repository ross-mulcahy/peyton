const command='node --test';
const seen=(rows,wrapper=false)=>Array.isArray(rows)&&rows.some(r=>r?.exitCode===0&&(r.command===command||(wrapper&&r.command==="/bin/zsh -lc 'node --test'")));
export function receipt(build,check){
 if(typeof build?.tree!=='string'||!build.tree||build.tree!==check?.tree||check.passed!==true||build.truncated===true)return null;
 return seen(build.reported)&&seen(build.recorded,true)?{command,exitCode:0}:null;
}

export async function readReport(load) {
 let text;
 try {text=await (await load()).text()} catch {return 'offline'}
 let report;
 try {report=JSON.parse(text)} catch {return 'invalid'}
 if(typeof report?.ok!=='boolean')return 'invalid';
 return report.ok && Object.keys(report.errors??{}).length===0?'ready':'degraded';
}

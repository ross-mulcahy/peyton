export async function readReport(load) {
 let response;
 try {response=await load()} catch {return 'offline'}
 try {
  const report=await response.json();
  return report.ok && !report.errors?.length ? 'ready':'degraded';
 }catch{return 'invalid'}
}

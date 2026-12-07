import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, realpath, stat, readdir, rm } from 'node:fs/promises';
import { resolve, relative, join, isAbsolute, basename, extname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { fail, text } from './store.mjs';
const hash = value => createHash('sha256').update(value).digest('hex');
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const sensitive = p => p.split(/[\\/]/).some(s => /^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.codex|connections\.private\.json|node_modules)$/i.test(s));
function relativePath(value) { const p = text(value, 'Test path', 2000, true); if (isAbsolute(p) || p.split(/[\\/]/).includes('..') || sensitive(p)) throw fail('Use a project-relative, non-sensitive test path.'); return p; }
export function testProfile(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!plain(value) || value.version !== 1) throw fail('Use a version 1 test profile.');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean' || value.autoVerify !== undefined && typeof value.autoVerify !== 'boolean' || value.completePhaseOnPass !== undefined && typeof value.completePhaseOnPass !== 'boolean') throw fail('Test profile switches must be booleans.');
  const commands = value.commands ?? [];
  if (!Array.isArray(commands) || commands.length > 8) throw fail('Use up to 8 test commands.');
  const normalized = commands.map(c => {
    if (!plain(c) || !Array.isArray(c.argv) || !c.argv.length || c.argv.length > 30 || !c.argv.every(a => typeof a === 'string' && a.length <= 2000) || !['build','test'].includes(c.kind)) throw fail('Each check needs build/test kind and a command argument array.');
    const timeoutSeconds = c.timeoutSeconds ?? 60; if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) throw fail('Test command timeouts must be 1–300 seconds.');
    return { name: text(c.name, 'Check name', 100, true), kind: c.kind, argv: c.argv, timeoutSeconds };
  });
  const sources = value.sources ?? [], targets = value.targets ?? [];
  if (!Array.isArray(sources) || sources.length > 50 || !Array.isArray(targets) || targets.length > 10) throw fail('Use up to 50 source files and 10 build targets.');
  let browser = null, native = null;
  if (value.browser) {
    const b = value.browser; if (!plain(b) || !Array.isArray(b.steps) || !b.steps.length || b.steps.length > 40) throw fail('Browser checks need 1–40 steps.');
    if (b.url) { const u = new URL(b.url); if (u.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(u.hostname)) throw fail('Browser test URLs must use loopback HTTP.'); }
    if (!b.url && !b.webRoot) throw fail('Configure a local URL or static web root.');
    browser = { ...(b.url ? { url: b.url } : { webRoot: relativePath(b.webRoot) }), steps: b.steps.map(s => {
      if (!plain(s) || !['click','fill','select','visible','text','count','value'].includes(s.action)) throw fail('Unsupported browser test action.');
      const selector = text(s.selector, 'Test selector', 500, true); if (/^(?:javascript|file|https?):/i.test(selector)) throw fail('Use a DOM selector, not a URL.');
      if (s.action === 'count' && (!Number.isInteger(s.count) || s.count < 0 || s.count > 10000)) throw fail('Invalid expected count.');
      return { action: s.action, selector, value: text(s.value ?? '', 'Expected text/value', 2000), ...(s.action === 'count' ? { count: s.count } : {}) };
    }) };
  }
  if (value.native) { if (!plain(value.native)) throw fail('Invalid native smoke profile.'); native = { executable: relativePath(value.native.executable) }; }
  if (!commands.length && !browser && !native) throw fail('Configure at least one check.');
  return { version: 1, enabled: value.enabled !== false, autoVerify: value.autoVerify === true, completePhaseOnPass: value.completePhaseOnPass === true, commands: normalized, sources: sources.map(relativePath), targets: targets.map(relativePath), browser, native };
}
export function verificationPhase(project, phase) { return project.testProfile?.enabled && project.testProfile.autoVerify && /^(?:(?:automated |local )?(?:verify|verification|tests?|testing|qa))$/i.test(phase?.name?.trim() ?? '') && phase.assignment?.provider !== 'manual'; }
// Reuse passing local evidence only for the same phase, plan, profile and file contents.
export async function currentVerification(project, ticket, phase, runs) {
  const run = runs.filter(r => r.ticketId === ticket.id && ['execute','verification'].includes(r.type)).at(-1);
  if (run?.type !== 'verification' || run.status !== 'succeeded' || !run.report?.passed || run.phaseId !== phase?.id || run.revision !== ticket.revision) return null;
  const previous = run.context;
  if (previous?.project?.path !== project.path || JSON.stringify(previous?.project?.testProfile) !== JSON.stringify(project.testProfile) || JSON.stringify(previous?.ticket?.phases) !== JSON.stringify(ticket.phases)) return null;
  try {
    const root = await realpath(project.path), profile = testProfile(project.testProfile);
    if ((await fingerprint(root, profile.sources)).sha256 !== run.report.source?.sha256 || (await fingerprint(root, profile.targets)).sha256 !== run.report.targets?.sha256) return null;
    return run;
  } catch { return null; }
}
export async function evidenceFingerprint(project){
 if(!project.path||!project.testProfile?.enabled)return null;
 try{const root=await realpath(project.path),profile=testProfile(project.testProfile);return hash(JSON.stringify({profile,source:(await fingerprint(root,profile.sources)).sha256,targets:(await fingerprint(root,profile.targets)).sha256}));}catch{return null;}
}
export async function confined(root, path) { const full = resolve(root, path); const actual = await realpath(full); const rel = relative(root, actual); if (!rel || rel.startsWith('..') || isAbsolute(rel) || full !== actual || sensitive(rel)) throw fail('Test paths must stay within the project without symlinks.'); return actual; }
async function fingerprint(root, paths) { const values = []; for (const path of paths) { const full = await confined(root,path); const info = await stat(full); if (!info.isFile() || info.size > 32*1024*1024) throw fail('Fingerprint targets must be files under 32 MiB.'); values.push({ path, sha256: hash(await readFile(full)), modifiedAt: info.mtime.toISOString() }); } return { sha256: hash(JSON.stringify(values.map(v=>[v.path,v.sha256]))), files: values }; }
export function sandboxPolicy(root, output) { return `(version 1) (allow default) (deny file-write*) (allow file-write* (subpath ${JSON.stringify(root)}) (subpath ${JSON.stringify(output)}) (literal "/dev/null")) (deny network*)`; }
async function command(argv, {root,output,signal,timeoutSeconds=60,onEvent,native=false}) {
  if (process.platform !== 'darwin') throw Error('This local command adapter currently requires macOS sandbox-exec.');
  const env = {...process.env, TMPDIR:output, PYTHONDONTWRITEBYTECODE:'1', PEYTON_TEST_OUTPUT_DIR:output};
  for(const key of Object.keys(env)) if(/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i.test(key)) delete env[key];
  onEvent({type:'test_command',text: `${native?'Native smoke':'Sandboxed check'}: ${argv.join(' ').slice(0,1000)}`});
  return await new Promise(resolveResult=>{
    const child=spawn('/usr/bin/sandbox-exec',['-p',sandboxPolicy(root,output),...argv],{cwd:root,env,stdio:['ignore','pipe','pipe'],detached:true});
    let outputText='',timedOut=false,killTimer;
    const stop=()=>{try{process.kill(-child.pid,'SIGTERM')}catch{};killTimer=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL')}catch{}},1000);killTimer.unref()};
    const timer=setTimeout(()=>{timedOut=true;stop()},timeoutSeconds*1000);signal.addEventListener('abort',stop,{once:true});
    const append=chunk=>{outputText=(outputText+chunk.toString()).slice(-80000)};child.stdout.on('data',append);child.stderr.on('data',append);
    let done=false;const finish=(code,error)=>{if(done)return;done=true;clearTimeout(timer);clearTimeout(killTimer);signal.removeEventListener('abort',stop);resolveResult({passed:code===0&&!signal.aborted&&!timedOut,exitCode:code,log:outputText,error:error?.message??(timedOut?'Timed out':signal.aborted?'Cancelled':'')})};
    child.on('error',e=>finish(null,e));child.on('close',code=>finish(code));if(signal.aborted)stop();
  });
}
async function staticServer(root) {
  const server=http.createServer(async(req,res)=>{try{
    if(req.method!=='GET'&&req.method!=='HEAD')throw Error('Read-only test server');
    const path=decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname);let full=resolve(root,'.'+path);if((await stat(full)).isDirectory())full=join(full,'index.html');
    full=await confined(root,relative(root,full));const info=await stat(full);if(!info.isFile()||info.size>8*1024*1024)throw Error('Invalid test asset');
    res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml'})[extname(full)]||'application/octet-stream');res.end(await readFile(full));
  }catch{res.writeHead(404);res.end('Not found')}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));return {url:`http://127.0.0.1:${server.address().port}`,close:async()=>{server.closeAllConnections();await new Promise(r=>server.close(r))}};
}
export async function browserCheck(config,{root,output,signal,onEvent}) {
  const {chromium}=await import('playwright-core');let host,browser,context;
  const checks=[],errors=[];
  try {
    if(config.webRoot)host=await staticServer(config.webRoot === '.' ? root : await confined(root,config.webRoot));const url=config.url??host.url,origin=new URL(url).origin;
    browser=await chromium.launch({channel:'chrome',headless:true,timeout:15000});
    const abort=()=>browser.close().catch(()=>{});signal.addEventListener('abort',abort,{once:true});
    context=await browser.newContext({viewport:{width:1100,height:800},serviceWorkers:'block'});
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    await context.tracing.start({screenshots:true,snapshots:true,sources:false});
    const page=await context.newPage();page.setDefaultTimeout(5000);page.on('pageerror',e=>errors.push(e.message.slice(0,1000)));
    page.on('dialog',dialog=>dialog.dismiss());await page.goto(url,{waitUntil:'domcontentloaded',timeout:15000});
    for(const step of config.steps){if(signal.aborted)throw Error('Cancelled');const locator=page.locator(step.selector);onEvent({type:'browser_step',text:`${step.action}: ${step.selector}`});
      if(step.action==='click')await locator.click();else if(step.action==='fill')await locator.fill(step.value);else if(step.action==='select')await locator.selectOption(step.value);
      else if(step.action==='visible')await locator.waitFor({state:'visible'});
      else await page.waitForFunction(({selector,action,value,count})=>{const elements=document.querySelectorAll(selector),el=elements[0];return action==='count'?elements.length===count:action==='value'?el?.value===value:el?.textContent?.includes(value)},step,{timeout:5000});
      checks.push({name:`${step.action} ${step.selector}`,passed:true});}
    if(errors.length)throw Error('Browser page errors: '+errors.join('; '));
    await page.screenshot({path:join(output,'browser.png'),fullPage:false});
    return {passed:true,checks,errors};
  }catch(error){try{await context?.pages()[0]?.screenshot({path:join(output,'browser.png')})}catch{};return{passed:false,checks,error:error.message,errors}}
  finally{try{await context?.tracing.stop({path:join(output,'browser-trace.zip')})}catch{};await browser?.close().catch(()=>{});await host?.close();}
}
export async function runVerification({project,outputDirectory,signal,onEvent,commandImpl=command,browserImpl=browserCheck}) {
  const profile=testProfile(project.testProfile);if(!profile?.enabled)throw fail('Configure and enable a project test profile first.');
  const root=await realpath(project.path),output=join(root,'.peyton-test-output',randomUUID());await mkdir(output,{recursive:true,mode:0o700});
  const startedAt=new Date().toISOString(),checks=[],artifacts=[],warnings=[];let before,targets,passed=true;
  const save=async(name,bytes)=>{if(bytes.length>4*1024*1024||artifacts.reduce((n,a)=>n+a.bytes,0)+bytes.length>6*1024*1024){warnings.push(`${name}: evidence size limit reached`);return}const id=randomUUID();await mkdir(join(outputDirectory,'artifacts'),{recursive:true,mode:0o700});await writeFile(join(outputDirectory,'artifacts',id+'.bin'),bytes,{mode:0o600});const image=name.endsWith('.png');artifacts.push({id,path:'verification/'+name,filename:basename(name),kind:'file',media:image?'image':name.endsWith('.zip')?'download':'text',mime:image?'image/png':'application/octet-stream',bytes:bytes.length,sha256:hash(bytes)})};
  try {
    before=await fingerprint(root,profile.sources);
    for(const check of profile.commands){if(signal.aborted)throw Error('Cancelled');const result=await commandImpl(check.argv,{root,output,signal,onEvent,timeoutSeconds:check.timeoutSeconds});checks.push({name:check.name,kind:check.kind,passed:result.passed,exitCode:result.exitCode,error:result.error||(!result.passed?`Exited with code ${result.exitCode??'unknown'}; see command-${checks.length+1}.log.`:'')});await save(`command-${checks.length}.log`,Buffer.from(result.log));if(!result.passed){passed=false;break}}
    if(passed){targets=await fingerprint(root,profile.targets);if(profile.native){const executable=await confined(root,profile.native.executable);const result=await commandImpl([executable,'--smoke-test'],{root,output,signal,onEvent,timeoutSeconds:45,native:true});let report;try{report=JSON.parse(await readFile(await confined(root,relative(root,join(output,'report.json'))),'utf8'))}catch{};const valid=report?.format==='peyton-native-smoke'&&report.passed===true&&Array.isArray(report.checks)&&report.checks.length>0&&report.checks.every(c=>c.passed===true);checks.push({name:'Native application smoke',kind:'native-smoke',passed:result.passed&&valid,details:report?.checks??[],nativeCoverage:typeof report?.coverage==='string'?report.coverage.slice(0,2000):'',nativeBuild:typeof report?.build==='string'?report.build.slice(0,100):'',nativeVersion:typeof report?.version==='string'?report.version.slice(0,100):'',error:result.error||(!valid?'No valid fresh native smoke report':'')});passed&&=result.passed&&valid;await save('native.log',Buffer.from(result.log));if(report){await save('native-report.json',Buffer.from(JSON.stringify(report,null,2)));for(const entry of Array.isArray(report.attachments)?report.attachments.slice(0,8):[]){const name=entry?.file;try{if(typeof name!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\.(?:png|json)$/.test(name))throw Error('Invalid attachment name');const path=await confined(root,relative(root,join(output,name)));if(!path.startsWith(output+'/')||(await stat(path)).size>4*1024*1024)throw Error('Attachment outside output or too large');await save('native-'+name,await readFile(path));}catch{warnings.push('Native supplemental evidence unavailable or rejected');}}}try{await save('native.png',await readFile(await confined(root,relative(root,join(output,'screenshot.png')))))}catch{warnings.push('Native screenshot unavailable')}}
    if(profile.browser&&passed){const result=await browserImpl(profile.browser,{root,output,signal,onEvent});checks.push({name:'Browser interactions',kind:'browser-ui',...result});passed&&=result.passed;for(const name of ['browser.png','browser-trace.zip'])try{await save(name,await readFile(await confined(root,relative(root,join(output,name)))))}catch{warnings.push(name+' unavailable')}}
    if(before.sha256!==(await fingerprint(root,profile.sources)).sha256)throw Error('Source files changed during verification');
    if(targets.sha256!==(await fingerprint(root,profile.targets)).sha256)throw Error('Build targets changed during verification');}
  }catch(error){passed=false;checks.push({name:'Verification setup/integrity',kind:'setup',passed:false,error:error.message})}
  finally{await rm(output,{recursive:true,force:true})}
  const report={version:1,startedAt,endedAt:new Date().toISOString(),passed:passed&&!signal.aborted,checks,source:before,targets,coverage:checks.some(c=>c.kind==='native-smoke')?(checks.some(c=>c.kind==='browser-ui')?'native-smoke + browser-ui':'native-smoke'):checks.some(c=>c.kind==='browser-ui')?'browser-ui':'command-tests',limitations:[...(checks.some(c=>c.kind==='native-smoke')?['Native smoke exercises app-owned logic and rendering. It does not independently verify every mouse/keyboard interaction; no Xcode UI test was run.']:profile.native?['Native smoke was not run because an earlier check failed.']:[]),...(profile.browser&&!checks.some(c=>c.kind==='browser-ui')?['Browser interactions were not run because an earlier check failed.']:[])],warnings};
  await save('report.json',Buffer.from(JSON.stringify(report,null,2)));return{report,artifacts,artifactWarnings:warnings};
}

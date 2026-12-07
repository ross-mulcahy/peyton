import {saveScreenshot,readScreenshot,selectedScreenshots} from './lib/ticket-images.mjs';
import { projectSourceCommit } from './lib/project-git.mjs';
import { createContext7, documentationPlan } from './lib/context7.mjs';
import {createLiveBenchmark} from './lib/live-benchmark.mjs';
import {selectedSkills,skillPolicyVersion} from './lib/worker-skills.mjs';
import {usageReport} from './lib/ai-usage.mjs';
import {efficiencyVersion,workflowState,repeatedBlocker} from './lib/ai-efficiency.mjs';
import { grantPermission, assertProjectPermission, permissionContext, permissionAdministrationQuestion, activePermissions } from './lib/project-permissions.mjs';
import { liveWaiting, bundleIdentity, armLiveConfirmation, assertLiveConfirmed } from './lib/live-confirmation.mjs';
import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createDiagnostics, diagnosticRoute, diagnosticReason } from './lib/diagnostics.mjs';
import { previewTestProfile, browserSetup, capabilityRecoveryKey, testProfile, runVerification, currentVerification, evidenceFingerprint } from './lib/verification.mjs';
import { folderGrant, effectiveFileAccess } from './lib/folder-access.mjs';
import { phaseRecommendation, routingPolicyVersion, acceptedRunEvidence } from './lib/recommendations.mjs';
import { buildProjectKnowledge } from './lib/project-knowledge.mjs';
import { readBuildInfo } from './lib/build-info.mjs';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, mkdir, realpath, stat, access } from 'node:fs/promises';
import { constants, existsSync, mkdirSync, openSync, writeFileSync, readFileSync, closeSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, id, now, fail, text, choice, phases, statuses } from './lib/store.mjs';
import { codexStatus, buildPrompt, runCodex, runDeepSeek, validateResult, listCodexModels } from './lib/workers.mjs';
import { ticketBaseline, reviewUnresolved } from './lib/ticket-state.mjs';
import { recordChange, decisionSignature, validateDecision, prepareDecision } from './lib/decision-review.mjs';
import { isProjectIdea } from './lib/captures.mjs';
import { createBilling, amount } from './lib/billing.mjs';
import { createQueue, planSignature } from './lib/queue.mjs';
import { createConnections } from './lib/connections.mjs';
import { createTrash } from './lib/trash.mjs';
import { createICloud, captureTemplate } from './lib/icloud.mjs';
import { createBackups } from './lib/backups.mjs';
import { beginArtifacts, finishArtifacts, readArtifact } from './lib/artifacts.mjs';

import { assignment, projectContext, validateDependencies, assertUnblocked, blockers, efforts } from './lib/planning.mjs';

const root = dirname(fileURLToPath(import.meta.url));
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

export function createApp({ dataDir = join(root, 'data'), workers = { codex: runCodex, deepseek: runDeepSeek }, checkCodex = codexStatus, getModels = listCodexModels, connectionOptions, cloudOptions, verificationOptions = {}, benchmarkOptions = {}, context7Options = {} } = {}) {
  const buildInfo = readBuildInfo(root);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = join(dataDir, '.server.lock');
  let lock;
  try { lock = openSync(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    try { owner = JSON.parse(readFileSync(lockPath, 'utf8')); }
    catch { throw fail('Cannot read the server lock. Stop Peyton before removing data/.server.lock.', 409); }
    let alive = true;
    try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
    if (alive) throw fail('Peyton is already running with this data folder. Open its existing localhost page.', 409);
    unlinkSync(lockPath);
    lock = openSync(lockPath, 'wx', 0o600);
  }
  writeFileSync(lock, JSON.stringify({ pid: process.pid })); closeSync(lock);
  let store;
  try { store = createStore(dataDir); }
  catch (error) { unlinkSync(lockPath); throw error; }
  const diagnostics=createDiagnostics(dataDir),requestContext=new AsyncLocalStorage();
  let diagnosticBatch=null;
  const recordDiagnostic=(event,fields)=>{const entry=[event,{requestId:requestContext.getStore()?.requestId,...fields}];if(diagnosticBatch)diagnosticBatch.push(entry);else diagnostics.log(...entry)};
  const originalPut=store.put,originalAtomic=store.atomic;
  store.put=(table,value)=>{
    let before;try{before=store.get(table,value.id,{includeDeleted:true})}catch{}
    const result=originalPut(table,value);
    if(['tickets','runs','queue','projects','captures','workspace_policies','local_settings'].includes(table)){
      const signature=v=>JSON.stringify([v?.status,v?.condition,v?.revision,v?.changeVersion,v?.decisionReviews?.at(-1)?.status,v?.questions?.map(q=>Boolean(q.answer)),v?.approval?.at,v?.paused,v?.providers,v?.reason,v?.path,v?.updatedAt]);
      if(signature(before)!==signature(value))recordDiagnostic('state.changed',{table,recordId:value.id,projectId:value.projectId,ticketId:value.ticketId,runId:table==='runs'?value.id:undefined,phaseId:value.phaseId,queueId:table==='queue'?value.id:undefined,reviewId:value.decisionReviews?.at(-1)?.id,status:value.status,revision:value.revision,changeVersion:value.changeVersion,provider:value.provider,type:value.type,workspace:value.workspace,action:value.decisionReviews?.at(-1)?.proposal?.action,decisionStatus:value.decisionReviews?.at(-1)?.status,outcome:value.result?.outcome,questionCount:value.questions?.length,answeredCount:value.questions?.filter(q=>q.answer).length,allowEdits:value.allowEdits,reasonCode:(value.reason||value.error)?diagnosticReason(value.reason||value.error):undefined});
      if(table==='runs' && value.events?.length && (before?.events?.at(-1)?.at!==value.events.at(-1)?.at) && (!before?.events?.length || Date.parse(value.events.at(-1).at)-Date.parse(before.events.at(-1).at)>10000 || value.events.at(-1).type==='agent_message'))recordDiagnostic('run.activity',{runId:value.id,ticketId:value.ticketId,provider:value.provider,eventCount:value.events.length});
    }return result;
  };
  store.atomic=fn=>{let batch;try{const result=originalAtomic(()=>{diagnosticBatch=[];const value=fn();batch=diagnosticBatch;return value});diagnosticBatch=null;for(const entry of batch)diagnostics.log(...entry);return result}finally{diagnosticBatch=null}};
  diagnostics.log('service.started',{build:buildInfo.build});
  const csrf = randomBytes(32).toString('hex');
  const active = new Map();
  const settings = createConnections(dataDir, connectionOptions);
  let context7;
  settings.then(connection => { context7 = createContext7(store, { ...context7Options, config: connection.context7Config }); }).catch(() => {});
  settings.catch(() => {}); // Requests surface an initialization error without leaking credentials.
  const billing = createBilling(store);
  let queue;
  let reviewPumping = false, closing = false;
  const notifyUpdate = input => {
    if (store.all('notifications').some(item => item.key === input.key)) return;
    store.put('notifications', { id: id(), ...input, title: String(input.title).slice(0, 200), message: String(input.message).slice(0, 1000), readAt: null, createdAt: now() });
  };
  let cloud;
  const backups = createBackups(store, dataDir, { onSaved: async meta => cloud?.copyBackup(meta, await backups.read(meta.id)) });
  let maintenance = false, writesInFlight = 0;
  const maintain = async operation => {
    if (maintenance || active.size || writesInFlight > 1) throw fail('Finish or cancel active work before backing up or restoring the workspace.', 409);
    maintenance = true;
    try { return await operation(); } finally { maintenance = false; }
  };
  cloud = createICloud({ store, dataDir, backups, ...cloudOptions, exclusive: maintain, canRun: () => !maintenance && !active.size && !writesInFlight });
  let connection = null, connectionAt = 0;
  let catalog = null;
  const models = async () => {
    if (!catalog) catalog = getModels().then(models => { setTimeout(() => { catalog = null; }, 300000).unref(); return models; }).catch(error => { catalog = null; throw error; });
    return catalog;
  };
  const providerPolicies = () => Object.fromEntries(['work', 'personal'].map(workspace => [workspace, store.get('workspace_policies', workspace).providers]));
  const allowedProviders = workspace => store.get('workspace_policies', workspace).providers;
  const assertProvider = (workspace, provider) => {
    if (!allowedProviders(workspace).includes(provider)) throw fail(`${provider === 'codex' ? 'Codex' : 'DeepSeek'} is not allowed in ${workspace === 'work' ? 'Work' : 'Personal'}. Update provider permissions in Connections or choose an allowed provider.`, 403);
  };
  const benchmarks=createLiveBenchmark({store,dataDir,buildInfo,active,isBusy:()=>active.size>0||context7?.busy||maintenance||reviewPumping||closing,allowedProviders,rates:billing.rates,models,credentials:async()=>(await settings).privateConfig(),codexAvailable:async()=>(await checkCodex()).available,...benchmarkOptions,onFinished:report=>notifyUpdate({key:report.id,workspace:report.workspace,kind:'attention',title:'Live benchmark '+report.status,message:'Open Spending controls to review benchmark quality, usage and costs.'})});
  const trash = createTrash({ store, isBusy: () => active.size > 0 || Boolean(context7?.busy) || maintenance });
  const snapshot = () => ({ projects: store.all('projects'), tickets: store.all('tickets'), runs: store.all('runs'), captures: store.all('captures'), trash: trash.list(), providerPolicies: providerPolicies(), queue: queue?.list() ?? [], queueSettings: queue?.preferences() ?? { paused: false }, notifications: store.all('notifications'), billingRates: billing.rates(), benchmarks:Object.fromEntries(['work','personal'].map(space=>[space,benchmarks.list(space)])), aiUsage:Object.fromEntries(['work','personal'].map(workspace=>[workspace,usageReport({runs:store.all('runs',{includeDeleted:true}),tickets:store.all('tickets',{includeDeleted:true}),workspace})])), spending: Object.fromEntries(store.all('tickets').map(ticket => [ticket.id, billing.usage(ticket.id)])) });
  const hasActive = () => active.size > 0 || Boolean(context7?.busy);
  const findRun = ticketId => store.all('runs').find(r => r.ticketId === ticketId && r.status === 'running');
  const projectPath = async input => {
    const value = text(input ?? '', 'Project folder', 2000);
    if (!value) return '';
    if (!value.startsWith('/')) throw fail('Use an absolute project folder path.');
    let path;
    try { path = await realpath(value); if (!(await stat(path)).isDirectory()) throw new Error(); }
    catch { throw fail('Project folder does not exist or is not a directory.'); }
    return path;
  };
  const connections = async () => {
    if (!connection || Date.now() - connectionAt > 15000) { connection = await checkCodex(); connectionAt = Date.now(); }
    await settings;
    return { codex: connection, deepseek: (await settings).publicStatus(), context7: context7.status() };
  };
  const recommend = async (ticket, project) => {
    const providers = [...allowedProviders(ticket.workspace)];
    const status = await connections();
    let catalog = [], catalogError = false;
    if (providers.includes('codex') && status.codex.available) {
      try { catalog = await models(); } catch { catalogError = true; }
    }
    return ticket.phases.map(phase => phaseRecommendation({ ticket, project, phase, providers: providers.filter(p => allowedProviders(ticket.workspace).includes(p)), connections: status, models: catalog, catalogError, runs: store.all('runs').map(r=>({...r,accepted:acceptedRunEvidence(r,store.all('tickets'),store.all('runs'),ticket.workspace)})) }));
  };
  const draftRecommendations = async (run, values) => {
    if (run.type !== 'scope' || run.status !== 'succeeded' || run.imported) throw fail('Only unimported, successful project plans can be reviewed.', 409);
    const proposal = validateResult({ summary: run.result.summary, tickets: values }, 'scope');
    const drafts = proposal.tickets.map(t => ({ title: t.title.trim(), requirements: t.requirements.trim(), acceptance: t.acceptance.trim(), phases: t.phases.map(name => name.trim()) }));
    const project = store.get('projects', run.projectId);
    const status = await connections();
    let catalog = [], catalogError = false;
    if (allowedProviders(project.workspace).includes('codex') && status.codex.available) {
      try { catalog = await models(); } catch { catalogError = true; }
    }
    const providers = [...allowedProviders(project.workspace)];
    if (JSON.stringify(project) !== JSON.stringify(store.get('projects', project.id))) throw fail('Project changed. Refresh draft recommendations.', 409);
    const environment = { providers, codex: Boolean(status.codex.available), deepseek: { available: Boolean(status.deepseek.available), model: status.deepseek.model }, models: catalog.map(m => ({ model: m.model, isDefault: m.isDefault, efforts: m.efforts })) };
    const fingerprint = createHash('sha256').update(JSON.stringify({ project, drafts, environment, routingPolicyVersion })).digest('hex');
    const tickets = drafts.map((draft, index) => {
      const ticket = { ...draft, id: `draft-${index}`, workspace: project.workspace, provider: providers.includes(run.provider) ? run.provider : null, questions: [], revision: 1 };
      return { index, recommendations: draft.phases.map((name, phaseIndex) => ({ phaseIndex, name, ...phaseRecommendation({ ticket, project, phase: { id: `draft-${index}-${phaseIndex}`, name, status: 'pending' }, providers, connections: status, models: catalog, catalogError }) })) };
    });
    return { fingerprint, tickets, providers: providers.filter(p => status[p]?.available), models: environment.models, deepseekModel: status.deepseek.model, project, drafts };
  };
  const assertStablePrerequisite = ticket => {
    if (store.all('tickets').some(other => findRun(other.id) && blockers(other, store.all('tickets').map(item => item.id === ticket.id ? { ...item, status: 'ready' } : item)).some(item => item.id === ticket.id))) throw fail('Finish the dependent run before changing this prerequisite.', 409);
  };
  const normalizePhases = values => phases(values).map(phase => ({ ...phase, assignment: assignment(phase.assignment) }));
  const knowledgeFor = (project, ticket, query = '') => buildProjectKnowledge({ project, ticket, query, tickets: store.all('tickets'), runs: store.all('runs') });
  const promptFor = (run, project, ticket, phase) => buildPrompt({ type: run.type, project, ticket, phase, brief: run.brief, allowEdits: run.allowEdits, projectGit: run.context?.projectGit, screenshots: run.context?.ticketScreenshots ?? selectedScreenshots(ticket), imageMode: run.provider==='codex'?'images':'captions-only', documentation: run.context?.documentation ?? context7?.cached(project.workspace, project.documentation) ?? [], projectKnowledge: (run.context?.projectKnowledge ?? knowledgeFor(project, ticket, run.brief)).context,
    history: ticket ? store.all('runs').filter(r => r.ticketId === ticket.id && ['execute','verification'].includes(r.type) && r.result).slice(-4).map(r => ({ id:r.id, status:r.status, phase: r.phaseName, revision: r.revision, result: r.result, ...(r.report ? { verification: { passed:r.report.passed, coverage:r.report.coverage, checks:r.report.checks, limitations:r.report.limitations, source:r.report.source?.sha256, targets:r.report.targets?.sha256 } } : {}) })) : [],
    dependencies: ticket ? (ticket.dependencies ?? []).map(key => { const t = store.get('tickets', key); return { id: key, title: t.title, status: t.status, acceptance: t.acceptance, phases: t.phases.map(p => ({ name: p.name, evidence: p.evidence })), notes: t.notes }; }) : [] });
  async function quoteRun(input) {
    const ticket = input.type === 'scope' ? null : store.get('tickets', input.ticketId);
    const project = store.get('projects', ticket?.projectId ?? input.projectId);
    const phase = input.type === 'decision' ? null : ticket?.phases.find(p => p.status !== 'completed');
    const assigned = assignment(phase?.assignment);
    const provider = input.provider ?? assigned.provider ?? ticket?.provider ?? 'codex';
    assertProvider(project.workspace, provider);
    const model = input.model || assigned.model || (provider === 'deepseek' ? (await settings).privateConfig().model : '');
    const type = input.type ?? 'execute';
    const run = { type, provider, model, brief: input.brief ?? '', ...effectiveFileAccess({ type, provider, project, input }) };
    return billing.quote({ ...run, prompt: promptFor(run, project, ticket, phase), ticket, limitUsd: input.paidLimitUsd });
  }
  async function startVerification(input) {
    if (hasActive() || maintenance) throw fail('Finish active work before running automated checks.', 409);
    const ticket = store.get('tickets', input.ticketId), project = store.get('projects', ticket.projectId);
    if (ticket.liveConfirmation && ['awaiting_confirmation','artifact_unavailable','confirmed'].includes(ticket.liveConfirmation.status)) throw fail('This ticket is waiting for exact-build live confirmation, not more automated tests.',409);
    const profile = testProfile(project.testProfile);
    if (!profile?.enabled || !project.path) throw fail('Configure an enabled test profile and project folder first.');
    if(profile.ticketIds?.length&&!profile.ticketIds.includes(ticket.id))throw fail('This test plan is scoped to different tickets. Configure checks for this ticket before running verification.',409);
    const directory = await projectPath(project.path);
    const permission = effectiveFileAccess({ type: 'execute', provider: 'codex', project, input: { accessMode: 'inherit' }, directory });
    if (!permission.allowEdits) throw fail('Enable persistent read/write access for test outputs in this project folder.', 409);
    if (profile.browser?.url && Number(new URL(profile.browser.url).port) === server.address()?.port) throw fail('Use an isolated test server, not Peyton’s live workspace.');
    if (hasActive() || maintenance || JSON.stringify(project) !== JSON.stringify(store.get('projects',project.id)) || JSON.stringify(ticket) !== JSON.stringify(store.get('tickets',ticket.id))) throw fail('Workspace changed while preparing tests. Refresh and retry.',409);
    const queued = queue.current(ticket.id);
    if (queued && queued.id !== input.queueId) throw fail('This ticket is queued. Use its queue controls.',409);
    if (input.queueId) { const job=store.get('queue',input.queueId);if(job.updatedAt!==input.queueVersion||!(['queued','blocked'].includes(job.status)||input.recoveryOf&&job.status==='paused'))throw fail('Queue changed.',409); }
    const phase=ticket.phases.find(p=>p.status!=='completed');
    if(input.recoveryOf && (ticket.executionBlocker?.runId!==input.recoveryOf||ticket.executionBlocker.kind!=='capability_unavailable'||ticket.executionBlocker.owner!=='peyton'||!input.recoveryKey||input.recoveryKey!==await capabilityRecoveryKey(project,ticket)||ticket.questions.some(q=>!q.answer)||reviewUnresolved(ticket)))throw fail('The blocked phase changed before app-owned recovery.',409);
    const run={...(input.recoveryOf?{recoveryOf:input.recoveryOf,recoveryKey:input.recoveryKey}:{}),id:id(),type:'verification',provider:'local',projectId:project.id,ticketId:ticket.id,phaseId:phase?.id??null,phaseName:'Automated project checks',revision:ticket.revision,model:'',effort:'none',allowEdits:true,fileAccess:permission,status:'running',startedAt:now(),endedAt:null,events:[],result:null,error:'',brief:'',imported:false,queueId:input.queueId??null,context:{project:structuredClone(project),ticket:structuredClone(ticket)}};
    if(hasActive()||JSON.stringify(store.get('projects',project.id))!==JSON.stringify(project)||JSON.stringify(store.get('tickets',ticket.id))!==JSON.stringify(ticket)||input.queueId&&store.get('queue',input.queueId).updatedAt!==input.queueVersion||input.recoveryOf&&ticket.capabilityRecoveryAttempts?.some(a=>a.key===input.recoveryKey))throw fail('The blocked phase changed or recovery was already attempted.',409);
    const controller=new AbortController();active.set(run.id,controller);store.atomic(()=>{store.put('runs',run);if(input.recoveryOf||!ticket.baseline)store.put('tickets',{...ticket,baseline:ticket.baseline??ticketBaseline(ticket,run.startedAt,run.id),...(input.recoveryOf?{capabilityRecoveryAttempts:[...(ticket.capabilityRecoveryAttempts??[]).slice(-7),{key:input.recoveryKey,runId:run.id,sourceRunId:input.recoveryOf,status:'running',at:now()}]}:{}),updatedAt:now()})});
    const timer=setTimeout(()=>controller.abort('Verification time limit reached'),600000);timer.unref();
    const finish=async()=>{
      try {
        const evidence=await runVerification({project,outputDirectory:join(dataDir,'runs',run.id),signal:controller.signal,onEvent:event=>{const current=store.get('runs',run.id);store.put('runs',{...current,events:[...current.events.slice(-149),{...event,at:now()}]})},...verificationOptions});
        const report=evidence.report;
        const summary=report.passed?`Automated checks passed (${report.checks.length}). ${report.limitations.join(' ')}`:`Automated checks failed. ${report.checks.filter(c=>!c.passed).map(c=>c.error||c.name).join('; ')}`;
        store.put('runs',{...store.get('runs',run.id),...evidence,status:controller.signal.aborted?'cancelled':report.passed?'succeeded':'failed',endedAt:now(),error:report.passed?'':summary,result:{outcome:report.passed?'completed':'needs_input',summary,deliverables:['Saved verification report, bounded logs and available screenshots/traces.'],questions:[]}});
        const current=store.get('tickets',ticket.id);
        if(input.recoveryOf){
          const attempt=current.capabilityRecoveryAttempts?.find(a=>a.runId===run.id);
          if(attempt)attempt.status=report.passed?'passed':'failed';
          if(report.passed&&current.executionBlocker?.runId===input.recoveryOf&&current.revision===ticket.revision&&input.recoveryKey===await capabilityRecoveryKey(project,current)&&!current.questions.some(q=>!q.answer)&&!reviewUnresolved(current)){
            const previous=current.executionBlocker;delete current.executionBlocker;current.condition='';current.status='ready';
            store.put('runs',{...store.get('runs',run.id),capabilityRecovery:{previousBlocker:previous,resolvedAt:now(),phaseCompleted:false,action:'Return passing app-owned evidence to the assigned worker'}});
          }
          current.updatedAt=now();store.put('tickets',current);
        }
        if(report.passed&&!current.liveConfirmation&&profile.completePhaseOnPass&&phase&&phase.assignment?.provider!=='manual'&&/^(?:(?:automated |local )?(?:verify|verification|tests?|testing|qa))$/i.test(phase.name)&&current.revision===ticket.revision&&!current.questions.some(q=>!q.answer)&&!reviewUnresolved(current)&&!blockers(current,store.all('tickets')).length) {
          current.baseline??=ticketBaseline(ticket,run.startedAt,run.id);current.phases.find(p=>p.id===phase.id).status='completed';current.phases.find(p=>p.id===phase.id).evidence=summary;current.status=current.phases.every(p=>p.status==='completed')?'review':'ready';current.condition='';armLiveConfirmation(current,project,run.id);current.updatedAt=now();store.put('tickets',current);
        }
        if(report.passed&&current.liveConfirmation&&phase&&/^(?:(?:automated |local )?(?:verify|verification|tests?|testing|qa))$/i.test(phase.name)){armLiveConfirmation(current,project,run.id,phase);current.updatedAt=now();store.put('tickets',current);}
      }catch(error){store.put('runs',{...store.get('runs',run.id),status:controller.signal.aborted?'cancelled':'failed',error:String(error.message).slice(0,8000),endedAt:now()})}
      finally{clearTimeout(timer);active.delete(run.id);const finished=store.get('runs',run.id);notifyUpdate({key:`run:${run.id}:finished`,workspace:ticket.workspace,ticketId:ticket.id,runId:run.id,kind:finished.status==='succeeded'?'complete':'attention',title:'Automated checks finished',message:finished.result?.summary??finished.error});queue.onRunFinished(finished);kickDecisionReviews()}
    };setImmediate(()=>finish().catch(console.error));return run;
  }
  async function startRun(input) {
    if (input.type === 'verification') return startVerification(input);
    if (hasActive() || maintenance) throw fail('Work is already active. Finish the current run or workspace operation first.', 409);
    const type = choice(input.type, ['scope', 'execute', 'decision'], 'run type');
    const ticket = type !== 'scope' ? store.get('tickets', input.ticketId) : null;
    const decisionReview = type === 'decision' ? ticket.decisionReviews?.find(review => review.id === input.decisionReviewId) : null;
    if (type === 'decision' && (!decisionReview || !['pending', 'awaiting_provider', 'failed', 'interrupted'].includes(decisionReview.status) || decisionReview.version !== ticket.changeVersion)) throw fail('This decision review is no longer current. Refresh the ticket.', 409);
    if (type === 'execute' && ticket.liveConfirmation && ['awaiting_confirmation','artifact_unavailable','confirmed'].includes(ticket.liveConfirmation.status)) throw fail('Use the exact-build live confirmation form. Do not rerun mock tests.',409);
    if (type === 'execute' && reviewUnresolved(ticket)) throw fail('Review and approve Peyton’s assessment of the answers or decisions before executing more work.', 409);
    const project = store.get('projects', ticket?.projectId ?? input.projectId);
    const phase = input.type === 'decision' ? null : ticket?.phases.find(p => p.status !== 'completed');
    const projectOperation=type==='execute'&&input.projectOperation?(()=>{const grant=assertProjectPermission(project,input.projectOperation);return{permissionId:grant.id,capability:grant.capability,resource:grant.resource,actions:input.projectOperation.actions};})():null;
    const executionEvidence=type==='execute'?await evidenceFingerprint(project):null;
    if(type==='execute'&&ticket.executionBlocker?.fingerprint===workflowState(ticket,project,executionEvidence))throw fail('Verification is blocked: '+ticket.executionBlocker.reason+' Peyton needs new evidence or an available test capability before repeating this phase.',409);
    if(type==='execute'&&ticket.loopGuard?.fingerprint===workflowState(ticket,project,executionEvidence))throw fail(ticket.loopGuard.reason,409);
    const assigned = assignment(phase?.assignment);
    if (type === 'execute' && ticket && queue?.current(ticket.id) && queue.current(ticket.id).id !== input.queueId) throw fail('This ticket is queued. Pause or remove its queue entry before starting work directly.', 409);
    if (type === 'execute' && ticket) assertUnblocked(ticket, store.all('tickets'));
    if (type === 'execute' && assigned.provider === 'manual') throw fail('This phase is assigned to you. Complete it manually or change its assignment.');
    const provider = choice(input.provider ?? assigned.provider ?? ticket?.provider ?? 'codex', ['codex', 'deepseek'], 'provider');
    assertProvider(project.workspace, provider);
    if (input.retryOf && type === 'decision') throw fail('Retry decision reviews from Questions & decisions.');
    if (input.retryOf) {
      const previous = store.get('runs', input.retryOf);
      if (!['failed', 'cancelled', 'interrupted'].includes(previous.status)) throw fail('Stop the previous attempt before preparing a retry.', 409);
      if (previous.provider !== 'codex' || provider !== 'codex' || previous.type !== type || previous.projectId !== project.id || previous.ticketId !== (ticket?.id ?? null)) throw fail('A model retry must keep the original provider and task.');
      if (ticket && (previous.phaseId !== phase?.id || previous.revision !== ticket.revision)) throw fail('This ticket changed after the previous run. Open the ticket and review its current phase before starting.', 409);
      const available = await models();
      const selected = available.find(model => model.model === input.model);
      if (!selected || !selected.efforts.includes(input.effort)) throw fail('Select a model and effort returned by Codex.');
      if (previous.model ? selected.model === previous.model : selected.isDefault) throw fail('Choose a different model for this retry.');
    }
    if (type === 'execute' && ticket && !phase) throw fail('All phases are complete. Review the result or edit requirements to start again.');
    if (type === 'execute' && ticket?.questions.some(q => !q.answer)) throw fail('Answer the open questions before starting another run.');
    if (type === 'execute' && ticket && (!ticket.requirements || !ticket.acceptance)) throw fail('Add requirements and acceptance criteria before running a ticket.');
    if (provider === 'codex' && !(await checkCodex()).available) throw fail('Codex is not signed in with ChatGPT. Run codex login first.');
    const recommendation = type === 'execute' && input.recommendationPhaseId === phase?.id ? (await recommend(ticket, project)).find(r => r.phaseId === phase.id) : null;
    const credentials = provider === 'deepseek' ? (await settings).privateConfig() : null;
    if (provider === 'deepseek' && (!credentials.enabled || !credentials.apiKey)) throw fail('Connect and enable DeepSeek using the setup walkthrough in Connections.');
    const directory = await projectPath(project.path) || join(dataDir, 'scratch', project.id);
    const fileAccess = effectiveFileAccess({ type, provider, project, input, directory });
    const allowEdits = fileAccess.allowEdits;
    if (allowEdits) { try { await access(directory, constants.R_OK | constants.W_OK); } catch { throw fail('The project folder is not writable by Peyton. Check its macOS folder permissions before retrying.', 409); } }
    if (!project.path) await mkdir(directory, { recursive: true, mode: 0o700 });
    // Re-check after async connection/path work so concurrent requests cannot start duplicate runs.
    if (hasActive() || maintenance) throw fail('Work is already active.', 409);
    if (ticket) {
      if (JSON.stringify(store.get('tickets', ticket.id)) !== JSON.stringify(ticket)) throw fail('The ticket changed while preparing this run. Reload it first.', 409);
      if (type === 'execute') assertUnblocked(ticket, store.all('tickets'));
    }
    if (JSON.stringify(store.get('projects', project.id)) !== JSON.stringify(project)) throw fail('Project context changed. Reload before starting.', 409);
    // Permission and queue authorization may change while authentication/path checks await.
    assertProvider(project.workspace, provider);
    if (input.queueId) {
      const job = store.get('queue', input.queueId);
      if (!['queued', 'blocked'].includes(job.status) || job.updatedAt !== input.queueVersion || queue.preferences().paused) throw fail('Queue dispatch was paused or changed.', 409);
    } else if (type === 'execute' && ticket && queue?.current(ticket.id)) throw fail('This ticket is queued.', 409);
    const run = {
      id: id(), type, projectId: project.id, ticketId: ticket?.id ?? null,
      phaseId: phase?.id ?? null, phaseName: type === 'decision' ? 'Peyton decision review' : phase?.name ?? 'Scope',
      provider, model: text(input.model || assigned.model || (provider === 'deepseek' ? credentials.model : ''), 'Model', 100),
      effort: choice(input.effort ?? assigned.effort, efforts, 'effort'),
      allowEdits, fileAccess, status: 'running', startedAt: now(), endedAt: null,
      revision: ticket?.revision ?? null, brief: type === 'scope' ? text(input.brief, 'Brief', 12000, true) : '',
      events: [], result: null, error: '', imported: false,
      decisionReviewId: decisionReview?.id ?? null,
      retryOf: input.retryOf || null, queueId: input.queueId || null,
      context: { ticketScreenshots: selectedScreenshots(ticket), documentation: context7?.cached(project.workspace, project.documentation) ?? [], projectPermissions: permissionContext(project,type), ...(projectOperation ? { projectOperation } : {}), project: structuredClone(project), projectKnowledge: knowledgeFor(project, ticket, type === 'scope' ? input.brief : ''), ticket: ticket ? structuredClone(ticket) : null, dependencies: ticket ? (ticket.dependencies ?? []).map(key => { const prerequisite = store.get('tickets', key); return { id: key, title: prerequisite.title, status: prerequisite.status, acceptance: prerequisite.acceptance, phases: prerequisite.phases.map(p => ({ name: p.name, evidence: p.evidence })), notes: prerequisite.notes }; }) : [] }
    };
    if (recommendation) run.routing = { ...recommendation, reviewedAt: now(), choice: recommendation.selection && recommendation.selection.provider === run.provider && recommendation.selection.model === run.model && (run.provider !== 'codex' || recommendation.selection.effort === run.effort) ? 'recommendation' : 'manual_override' };
    let prompt = promptFor(run, project, ticket, phase);
    run.efficiency={version:efficiencyVersion,skillPolicyVersion,skills:selectedSkills({type,phase,ticket,history:ticket?store.all('runs').filter(r=>r.ticketId===ticket.id&&['execute','verification'].includes(r.type)&&r.result).slice(-4):[]}).map(({id,sha256})=>({id,sha256})),promptBytes:Buffer.byteLength(prompt),...(type==='execute'?{evidence:executionEvidence,stateFingerprint:workflowState(ticket,project,executionEvidence)}:{})};
    run.billing = billing.prepare(run, prompt, input, ticket);
    const controller = new AbortController();
    active.set(run.id, controller);
    store.atomic(() => {
      store.put('runs', run);
      if (ticket) {
        if (type === 'decision') {
          const review = ticket.decisionReviews.find(review => review.id === decisionReview.id);
          review.signature = decisionSignature(ticket, project, run.context.projectKnowledge.context.digest); review.status = 'running'; review.runId = run.id; review.error = '';
          store.put('tickets', { ...ticket, updatedAt: now() });
        } else store.put('tickets', { ...ticket, baseline: ticket.baseline ?? ticketBaseline(ticket, run.startedAt, run.id), status: 'in_progress', condition: '', updatedAt: now() });
      }
    });
    const timer = setTimeout(() => controller.abort('Time limit reached (15 minutes).'), 15 * 60 * 1000);
    timer.unref();
    const finish = async () => {
      try {
        const outputDirectory = join(dataDir, 'runs', run.id);
        let baseline = null;
        if(allowEdits&&provider==='codex'&&project.path){
          const receipt=await projectSourceCommit(project,{runId:run.id,stage:'before'});
          run.context.projectGit=receipt;prompt=promptFor(run,project,ticket,phase);
          store.put('runs',{...store.get('runs',run.id),context:run.context,efficiency:{...run.efficiency,promptBytes:Buffer.byteLength(prompt)}});
        }
        if (allowEdits && provider === 'codex') {
          try { baseline = await beginArtifacts(directory); }
          catch { store.put('runs', { ...store.get('runs', run.id), artifacts: [], artifactWarnings: ['Could not record a before-run file baseline.'] }); }
        }
        let result, workerError;
        try { result = validateResult(await workers[provider]({ run, prompt, directory, credentials, images: provider==='codex'?await Promise.all((run.context.ticketScreenshots??[]).map(meta=>readScreenshot(dataDir,ticket.id,meta).then(image=>image.path))):[], artifactDir: outputDirectory, signal: controller.signal,
          onEvent: event => {
            if (controller.signal.aborted) return;
            const current = store.get('runs', run.id);
            current.events = [...current.events.slice(-149), { ...event, at: now() }];
            // A long run can outgrow its event window. Keep its latest reported plan.
            if (event.type === 'todo_list' && Array.isArray(event.items)) current.plan = event.items;
            store.put('runs', current);
          } }), type); }
        catch (error) { workerError = error; }
        if (baseline && !controller.signal.aborted) {
          try { store.put('runs', { ...store.get('runs', run.id), ...await finishArtifacts(baseline, store.get('runs', run.id).events, outputDirectory, controller.signal) }); }
          catch { store.put('runs', { ...store.get('runs', run.id), artifacts: [], artifactWarnings: ['Some output snapshots could not be saved. Inspect the project files before accepting work.'] }); }
        }
        if(!controller.signal.aborted&&allowEdits&&provider==='codex'&&project.path){
          const receipt=await projectSourceCommit(project,{runId:run.id,stage:'after'});
          store.put('runs',{...store.get('runs',run.id),projectGit:receipt});
        }
        if (workerError) throw workerError;
        if (controller.signal.aborted) throw new Error(String(controller.signal.reason ?? 'Run cancelled.'));
        const loopFinding=type==='execute'?repeatedBlocker({...run,result},store.all('runs')):null;
        const finalEvidence=loopFinding||result.outcome==='blocked'?await evidenceFingerprint(project):null;
        store.atomic(() => {
          store.put('runs', { ...store.get('runs', run.id), ...(loopFinding?{loopDetected:loopFinding}:{}), status: 'succeeded', result, endedAt: now() });
          if (ticket && type === 'decision') {
            const current = store.get('tickets', ticket.id), review = current.decisionReviews.find(review => review.id === decisionReview.id);
            review.status = current.changeVersion === review.version ? 'ready' : 'superseded'; review.proposal = result; review.endedAt = now();
            store.put('tickets', { ...current, updatedAt: now() });
          } else if (ticket) {
            const current = store.get('tickets', ticket.id);
            const blocked=result.outcome==='blocked';
            const needsInput = blocked || result.questions.length > 0 || result.outcome === 'needs_input';
            if (!needsInput) current.phases.find(p => p.id === phase.id).status = 'completed';
            if (!needsInput) current.phases.find(p => p.id === phase.id).evidence = result.summary;
            const internalQuestions=result.questions.filter(permissionAdministrationQuestion);
            current.questions.push(...result.questions.filter(question=>!permissionAdministrationQuestion(question)&&!(loopFinding&&current.questions.some(q=>q.answer&&q.question.toLowerCase().replace(/\s+/g,' ').trim()===question.toLowerCase().replace(/\s+/g,' ').trim()))).map(question => ({ id: id(), question, answer: '', runId: run.id, createdAt: now() })));
            current.status = needsInput ? 'ready' : current.phases.every(p => p.status === 'completed') ? 'review' : 'ready';
            current.condition = blocked?'blocked':needsInput ? 'needs_input' : '';
            if(blocked)current.executionBlocker={...result.blocker,runId:run.id,phaseId:phase.id,revision:current.revision,at:now(),fingerprint:workflowState(current,project,finalEvidence)};else delete current.executionBlocker;
            if(result.permissionRequest || internalQuestions.length){
              const request=result.permissionRequest ? `Requested resource and actions (proposal only): ${JSON.stringify(result.permissionRequest)}.` : `Worker asked to inspect Peyton's own permissions: ${internalQuestions.join(' ')}`;
              recordChange(current,{kind:'decision',actor:'worker_permission_request',text:`${request} Check the authoritative saved project.permissions. Propose the missing specific permission with authorize; do not ask the owner to inspect or add an entry manually. No permission is granted by this request.`.slice(0,10000)});
              if(!current.questions.some(q=>!q.answer))current.condition='';
              if(result.permissionRequest&&!current.questions.some(q=>!q.answer)){
                const review=current.decisionReviews.at(-1),permission=result.permissionRequest;
                Object.assign(review,{status:'ready',localAssessment:true,sourceRunId:run.id,endedAt:now(),proposal:{action:'authorize',phaseId:'',summary:`Allow ${permission.actions.join(', ')} on ${permission.resource}. Approval saves this exact permission and queues ${phase.name}. Implementation and verification remain pending.`,permissionRequest:permission,questions:[],questionAnswers:[],revision:{title:'',requirements:'',acceptance:'',phases:[]},tickets:[]}});

              }

            }

            if(loopFinding){current.condition='workflow_loop';current.loopGuard={...loopFinding,at:now(),fingerprint:workflowState(current,store.get('projects',current.projectId),finalEvidence)};}
            armLiveConfirmation(current, store.get('projects',current.projectId), run.id);
            if(current.decisionReviews?.at(-1)?.localAssessment&&current.decisionReviews.at(-1).sourceRunId===run.id){const p=store.get('projects',current.projectId);current.decisionReviews.at(-1).signature=decisionSignature(current,p,null);}
            current.updatedAt = now();
            store.put('tickets', current);
          }
        });
      } catch (error) {
        const failedLoop=!controller.signal.aborted?repeatedBlocker({...run,status:'failed',error:String(error.message).slice(0,8000)},store.all('runs')):null;
        const failedEvidence=failedLoop?await evidenceFingerprint(project):null;
        store.atomic(() => {
          store.put('runs', { ...store.get('runs', run.id), ...(failedLoop?{loopDetected:failedLoop}:{}), status: controller.signal.aborted ? 'cancelled' : 'failed', error: controller.signal.aborted ? `${controller.signal.reason ?? 'Cancelled'}. Inspect any partial file changes.` : String(error.message).slice(0, 8000), endedAt: now() });
          if (ticket && type === 'decision') {
            const current = store.get('tickets', ticket.id), review = current.decisionReviews.find(review => review.id === decisionReview.id);
            review.status = current.changeVersion === review.version ? 'failed' : 'superseded'; review.error = String(error.message).slice(0, 1000);
            store.put('tickets', { ...current, updatedAt: now() });
          } else if(ticket){const current=store.get('tickets',ticket.id);if(failedLoop)current.loopGuard={...failedLoop,at:now(),fingerprint:workflowState(current,store.get('projects',current.projectId),failedEvidence)};store.put('tickets',{...current,status:'ready',condition:failedLoop?'workflow_loop':controller.signal.aborted?'cancelled':'failed',updatedAt:now()});}
        });
      } finally {
        clearTimeout(timer); active.delete(run.id);
        const finished = billing.finish(store.get('runs', run.id)); store.put('runs', finished);
        const currentTicket = ticket ? store.get('tickets', ticket.id) : null;
        const needsAnswer = currentTicket?.questions.some(question => !question.answer);
        const permissionReview=type==='execute' && ['pending','ready'].includes(currentTicket?.decisionReviews?.at(-1)?.status) && currentTicket.decisionReviews.at(-1)?.version===currentTicket.changeVersion && currentTicket.changeLog?.at(-1)?.actor==='worker_permission_request';
        const isBlocked=finished.result?.outcome==='blocked';
        const kind = isBlocked || finished.status !== 'succeeded' || needsAnswer || permissionReview ? 'attention' : 'complete';
        notifyUpdate({ key: `run:${run.id}:finished`, workspace: project.workspace, ticketId: ticket?.id ?? null, runId: run.id, kind,
          title: isBlocked?`${run.phaseName} blocked — awaiting Peyton`:type === 'decision' ? finished.status === 'succeeded' ? 'Peyton’s assessment is ready' : 'Decision review needs attention' : permissionReview ? currentTicket.decisionReviews.at(-1).status==='ready'?'Permission approval needed':'Preparing a permission request' : needsAnswer ? 'Your answer is needed' : finished.status !== 'succeeded' ? 'Work stopped' : currentTicket?.status === 'review' ? 'Deliverables ready for review' : 'Phase complete',
          message: `${ticket?.title ?? project.name} · ${run.phaseName}: ${permissionReview ? currentTicket.decisionReviews.at(-1).status==='ready'?'Review the specific access request in the ticket. No extra AI assessment was needed; work waits for your approval.':'Peyton is checking saved project access and preparing a specific approval. Work is paused; you do not need to inspect settings.' : needsAnswer ? 'Answer the questions in the ticket.' : finished.error || finished.result?.summary || finished.status}`.slice(0, 1000) });
        queue?.onRunFinished(finished);
        kickDecisionReviews();
      }
    };
    // Request returns before the worker completes; all progress is persisted for polling/reloads.
    setImmediate(finish);
    return run;
  }

  async function pumpDecisionReviews() {
    if (closing || reviewPumping || hasActive() || maintenance || writesInFlight) return;
    reviewPumping = true;
    try {
      if(!queue.preferences().paused){
        for(const job of queue.list().filter(j=>j.status==='paused'&&j.mode==='continue'&&!j.pauseRequested&&(/^(?:Blocked on Peyton:|Peyton restarted\.)/.test(j.reason??'')))){
          const ticket=store.get('tickets',job.ticketId),project=store.get('projects',ticket.projectId),blocker=ticket.executionBlocker;
          if(ticket.status==='done'||!blocker||blocker.phaseId!==ticket.phases.find(p=>p.status!=='completed')?.id||blocker.revision!==ticket.revision||ticket.phases.find(p=>p.status!=='completed')?.assignment?.provider==='manual'||blocker.kind!=='capability_unavailable'||blocker.owner!=='peyton'||ticket.questions.some(q=>!q.answer)||reviewUnresolved(ticket)||ticket.liveConfirmation&&['awaiting_confirmation','artifact_unavailable','confirmed'].includes(ticket.liveConfirmation.status)||job.accessMode==='read-only'||job.signature!==planSignature(ticket,project)||blockers(ticket,store.all('tickets')).length)continue;
          const key=await capabilityRecoveryKey(project,ticket).catch(()=>null);
          if(!key||ticket.capabilityRecoveryAttempts?.some(a=>a.key===key))continue;
          const run=await startVerification({ticketId:ticket.id,queueId:job.id,queueVersion:job.updatedAt,recoveryOf:blocker.runId,recoveryKey:key});
          store.put('queue',{...store.get('queue',job.id),status:'running',reason:'Peyton is running isolated native checks to recover this phase.',activeRunId:run.id,runIds:[...job.runIds,run.id],updatedAt:now()});return;
        }
      }
      for (const ticket of store.all('tickets')) {
        const review = ticket.decisionReviews?.find(review => review.status === 'pending');
        if (!review || Date.parse(review.eligibleAt)>Date.now() || review.waitForAnswers && ticket.questions.some(q=>!q.answer)) continue;
        try {
          if (!allowedProviders(ticket.workspace).includes('codex')) throw fail('Select a permitted provider for this review. Paid DeepSeek reviews require approval.');
          await startRun({ type: 'decision', ticketId: ticket.id, decisionReviewId: review.id, provider: 'codex', effort: 'low', allowEdits: false });
          break;
        } catch (error) {
          const fresh = store.get('tickets', ticket.id), item = fresh.decisionReviews.find(item => item.id === review.id);
          if (item.status === 'pending') { item.status = 'awaiting_provider'; item.error = String(error.message).slice(0, 1000); store.put('tickets', { ...fresh, updatedAt: now() }); }
        }
      }
    } finally { reviewPumping = false; }
  }
  function kickDecisionReviews() { if (!closing) setImmediate(() => pumpDecisionReviews().catch(error => console.error('Decision review:', error.message))); }
  const reviewTimer = setInterval(kickDecisionReviews, 250); reviewTimer.unref();

  queue = createQueue({ store, startRun, canRun: () => !reviewPumping && !hasActive() && !maintenance && !writesInFlight, quote: quoteRun,
    cancelRun: runId => active.get(runId)?.abort('Cancelled by you'), notify: notifyUpdate });
  queue.reconcileCompleted();
  for (const run of store.all('runs').filter(run => run.status === 'interrupted')) {
    const project = store.get('projects', run.projectId);
    notifyUpdate({ key: `run:${run.id}:finished`, workspace: project.workspace, ticketId: run.ticketId, runId: run.id, kind: 'attention', title: 'Work was interrupted', message: run.error });
  }

  async function api(method, path, body) {
    const usageMatch=path.match(/^\/api\/usage\/(work|personal)(?:\/([^/]+))?$/);
    if(method==='GET'&&usageMatch){if(usageMatch[2]&&store.get('projects',usageMatch[2]).workspace!==usageMatch[1])throw fail('Project belongs to another Space.',403);return usageReport({runs:store.all('runs',{includeDeleted:true}),tickets:store.all('tickets',{includeDeleted:true}),workspace:usageMatch[1],projectId:usageMatch[2]});}
    if(method==='GET'&&path==='/api/benchmarks/options'){let catalog=[];try{catalog=await models();}catch{}return{models:catalog};}
    if(method==='POST'&&path==='/api/benchmarks/quote')return benchmarks.quote(body);
    if(method==='POST'&&path==='/api/benchmarks') {if(maintenance)throw fail('Workspace maintenance is active.',409);return benchmarks.start(body);}
    const benchmarkCancel=path.match(/^\/api\/benchmarks\/(benchmark:[a-f0-9-]+)\/cancel$/);
    if(method==='POST'&&benchmarkCancel)return benchmarks.cancel(benchmarkCancel[1]);
    if(method==='GET'&&path==='/api/verification/browser-setup')return browserSetup();
    const testPreview=path.match(/^\/api\/projects\/([^/]+)\/test-profile\/preview$/);
    if(method==='POST'&&testPreview)return previewTestProfile(store.get('projects',testPreview[1]));
    if(method==='GET' && path==='/api/diagnostics')return diagnostics.status();
    if(method==='GET' && path==='/api/diagnostics/download')return diagnostics.download();
    if (maintenance && method !== 'GET') throw fail('A workspace backup or restore is in progress. Try again shortly.', 409);
    if (method === 'GET' && path === '/api/build') return buildInfo;
    if (method === 'GET' && path === '/api/desktop/status') {
      const updates = store.all('notifications').filter(item => !item.readAt);
      return { app: 'peyton', dataDirectory: await realpath(dataDir), pid: process.pid, buildInfo, active: hasActive(), maintenance, unreadCount: updates.length, latestUpdateId: updates.at(-1)?.id ?? null };
    }
    if (method === 'GET' && path === '/api/state') return { buildInfo, ...snapshot(), connections: await connections(), backups: await backups.list(), csrf, active: hasActive(), maintenance, icloud: cloud.status() };
    if (method === 'GET' && path === '/api/export') return { version: 1, exportedAt: now(), ...snapshot(), ...Object.fromEntries(['projects', 'tickets', 'runs', 'captures', 'trash', 'queue', 'notifications'].map(table => [table, store.all(table, { includeDeleted: true })])) };
    if (method === 'GET' && path === '/api/trash') return { trash: trash.list() };
    const deletePreview = path.match(/^\/api\/trash\/preview\/(projects|tickets|captures|runs)\/([^/]+)$/);
    if (method === 'GET' && deletePreview) return trash.preview(deletePreview[1], deletePreview[2]);
    const deleteMatch = path.match(/^\/api\/(projects|tickets|captures|runs)\/([^/]+)$/);
    if (method === 'DELETE' && deleteMatch) {
      const result = trash.remove(deleteMatch[1], deleteMatch[2], body.fingerprint);
      for (const job of queue.list().filter(job => !['completed', 'cancelled'].includes(job.status))) {
        try { store.get('tickets', job.ticketId); } catch { await queue.action(job.id, 'cancel'); }
      }
      return result;
    }
    const restoreTrash = path.match(/^\/api\/trash\/([^/]+)\/restore$/);
    if (method === 'POST' && restoreTrash) return trash.restore(restoreTrash[1]);
    if (method === 'POST' && path === '/api/runs/quote') return quoteRun(body);
    if (method === 'POST' && path === '/api/queue') return queue.enqueue(body);
    if (method === 'POST' && path === '/api/queue/settings') return queue.setPaused(body.paused);
    const queueAction = path.match(/^\/api\/queue\/([^/]+)\/(pause|resume|cancel|approve|estimate)$/);
    if (method === 'POST' && queueAction) return queueAction[2] === 'estimate' ? queue.estimate(queueAction[1]) : queue.action(queueAction[1], queueAction[2], body);
    if (method === 'POST' && path === '/api/billing/rates') {
      if (hasActive()) throw fail('Finish the active run before changing prices.', 409);
      return { rates: billing.saveRates(body) };
    }
    const budgetMatch = path.match(/^\/api\/tickets\/([^/]+)\/budget$/);
    if (method === 'POST' && budgetMatch) {
      const ticket = store.get('tickets', budgetMatch[1]);
      if (findRun(ticket.id)) throw fail('Wait for the active run before changing its budget.', 409);
      const budgetUsd = amount(body.budgetUsd);
      if (budgetUsd < billing.usage(ticket.id).spentUsd) throw fail('The budget cannot be lower than recorded spending and reservations.');
      return store.put('tickets', { ...ticket, budgetUsd, updatedAt: now() });
    }
    if (method === 'POST' && path === '/api/notifications/read') {
      const keys = body.ids;
      if (!Array.isArray(keys) || keys.length > 1000 || keys.some(key => typeof key !== 'string')) throw fail('Choose updates to mark read.');
      store.atomic(() => { for (const key of keys) store.put('notifications', { ...store.get('notifications', key), readAt: now() }); });
      return { ok: true };
    }
    const recommendationMatch = path.match(/^\/api\/tickets\/([^/]+)\/recommendations$/);
    if (method === 'GET' && recommendationMatch) {
      const ticket = store.get('tickets', recommendationMatch[1]);
      const project = store.get('projects', ticket.projectId);
      return { ticketId: ticket.id, updatedAt: ticket.updatedAt, recommendations: await recommend(ticket, project) };
    }
    if (method === 'GET' && path === '/api/models') return { models: await models() };
    if (method === 'POST' && path === '/api/captures') {
      const workspace = choice(body.workspace, ['work', 'personal'], 'workspace');
      const projectId = body.projectId ? text(body.projectId, 'Project ID', 100, true) : null;
      if (projectId && store.get('projects', projectId).workspace !== workspace) throw fail('Choose a project in the capture’s workspace.');
      return store.put('captures', { id: id(), workspace, projectId, intent: 'ticket', text: text(body.text, 'Idea', 8000, true), ticketId: null, createdAt: now() });
    }
    const captureMatch = path.match(/^\/api\/captures\/([^/]+)\/convert$/);
    if (method === 'POST' && captureMatch) return store.atomic(() => {
      const capture = store.get('captures', captureMatch[1]);
      if (capture.ticketId || capture.createdProjectId) throw fail('This idea has already been converted.', 409);
      if (isProjectIdea(capture)) throw fail('This is a new-project idea. Create its project first.');
      const project = store.get('projects', text(body.projectId || capture.projectId || '', 'Project ID', 100, true));
      if (capture.projectId && capture.projectId !== project.id) throw fail('This idea belongs to a specific project. Create its ticket in that project.', 409);
      if (project.workspace !== capture.workspace) throw fail('Keep this idea in its original Work or Personal workspace.', 403);
      const ticket = store.newTicket(project, { title: body.title || capture.text.split('\n')[0].slice(0, 200), requirements: capture.text, provider: null, captureId: capture.id });
      store.put('captures', { ...capture, projectId: project.id, ticketId: ticket.id, convertedAt: now() });
      return ticket;
    });
    const createProjectMatch = path.match(/^\/api\/captures\/([^/]+)\/create-project$/);
    if (method === 'POST' && createProjectMatch) {
      const folder = await projectPath(body.path);
      return store.atomic(() => {
        const capture = store.get('captures', createProjectMatch[1]);
        if (capture.ticketId || capture.createdProjectId) throw fail('This idea has already been converted.', 409);
        if (!isProjectIdea(capture)) throw fail('This capture belongs in a project’s ticket inbox.');
        const project = store.put('projects', { id: id(), name: text(body.name ?? (capture.proposedProjectName || capture.text.split('\n')[0].slice(0, 100)), 'Project name', 100, true),
          workspace: capture.workspace, brief: text(body.brief ?? capture.text, 'Project brief'), context: projectContext(body.context), decisions: [], path: folder,
          sourceCaptureId: capture.id, createdAt: now(), updatedAt: now() });
        store.put('captures', { ...capture, intent: 'project', projectId: project.id, createdProjectId: project.id, convertedAt: now() });
        return project;
      });
    }
    const screenshotMatch=path.match(/^\/api\/tickets\/([^/]+)\/screenshots(?:\/([^/]+))?$/);
    if(screenshotMatch){
      const ticket=store.get('tickets',screenshotMatch[1]),meta=ticket.screenshots?.find(s=>s.id===screenshotMatch[2]);
      if(method==='POST'&&!screenshotMatch[2])return saveScreenshot(store,dataDir,ticket.id,body);
      if(method==='GET'&&meta)return(await readScreenshot(dataDir,ticket.id,meta)).bytes;
      if(method==='DELETE'&&meta){
        if(meta.removedAt)throw fail('This screenshot is already removed.',409);
        meta.removedAt=now();ticket.updatedAt=new Date(Math.max(Date.now(),Date.parse(ticket.updatedAt||ticket.createdAt)+1)).toISOString();store.put('tickets',ticket);return ticket;
      }
      throw fail('Screenshot not found.',404);
    }
    const artifactMatch = path.match(/^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)(\/download)?$/);
    if (method === 'GET' && artifactMatch) {
      const { artifact, bytes } = await readArtifact(dataDir, store.get('runs', artifactMatch[1]), artifactMatch[2]);
      if (artifactMatch[3]) return bytes;
      return { artifact, text: artifact.media === 'text' ? bytes.subarray(0, 200000).toString('utf8') : null, truncated: artifact.media === 'text' && bytes.length > 200000, image: artifact.media === 'image' ? `data:${artifact.mime};base64,${bytes.toString('base64')}` : null };
    }
    const outputMatch = path.match(/^\/api\/runs\/([a-f0-9-]{36})\/output$/i);
    if (method === 'GET' && outputMatch) {
      const run = store.get('runs', outputMatch[1]);
      if (!run.result) throw fail('This run has no structured text output.', 404);
      return Buffer.from([`${run.phaseName} · ${run.provider}`, run.result.summary, ...(run.result.deliverables ?? []), ...(run.result.questions ?? []).map(question => `Question: ${question}`)].join('\n\n'));
    }
    const decisionResolve = path.match(/^\/api\/tickets\/([^/]+)\/decision-reviews\/([^/]+)\/resolve$/);
    if (method === 'POST' && decisionResolve) return store.atomic(() => {
      const ticket = store.get('tickets', decisionResolve[1]);
      if (findRun(ticket.id)) throw fail('Wait for this ticket’s active run before applying a decision review.', 409);
      const review = ticket.decisionReviews?.find(review => review.id === decisionResolve[2]);
      if (!review || !['ready', 'pending', 'failed', 'awaiting_provider', 'interrupted'].includes(review.status) || review.version !== ticket.changeVersion) throw fail('This assessment is no longer current. Refresh the ticket.', 409);
      const resolution = choice(body.resolution, ['approve', 'dismiss'], 'review resolution');
      const project = store.get('projects', ticket.projectId);
      const feedback = text(body.feedback ?? '', 'Decision review feedback', 10000);
      let answeredClarifications = false;
      if (body.clarificationAnswers !== undefined && (resolution !== 'approve' || review.proposal?.action !== 'clarify' || !Array.isArray(body.clarificationAnswers) || body.clarificationAnswers.length !== review.proposal.questions.length || body.clarificationAnswers.some(answer=>typeof answer!=='string' || !answer.trim() || answer.length>10000))) throw fail('Provide an answer for each proposed question.');
      if (resolution === 'approve') {
        if (review.status !== 'ready' || review.signature !== decisionSignature(ticket, project, review.localAssessment?null:knowledgeFor(project, ticket).context.digest)) throw fail('The ticket, evidence or project context changed. Request a fresh review.', 409);
        const proposal = validateDecision(review.proposal);
        if(ticket.liveConfirmation && ['awaiting_confirmation','artifact_unavailable'].includes(ticket.liveConfirmation.status) && ['resume','reopen','revise','ready_for_review','authorize'].includes(proposal.action)) throw fail('Record the live build confirmation first; passing mocks cannot clear this gate.',409);
        assertStablePrerequisite(ticket);
        const sourceRun = review.runId?store.get('runs', review.runId):null;
        const sources = sourceRun?.context?.projectKnowledge?.documents ?? [];
        for (const answer of proposal.questionAnswers ?? []) {
          const question = ticket.questions.find(question=>question.id === answer.questionId && !question.answer);
          const citations = answer.sourceIds.map(id=>sources.find(source=>source.sourceId === id));
          if (!question || citations.some(source=>!source || source.kind === 'user_decision' && !['applied', 'not_assessed'].includes(source.assessment))) throw fail('A proposed answer or its project sources are no longer valid. Request a fresh assessment.', 409);
          question.answer = text(answer.answer, 'Source-linked answer', 8000, true); question.answeredAt = now(); question.answerOrigin = 'project_context'; question.answerReviewId = review.id;
          question.answerSources = citations.map(source=>({ sourceId: source.sourceId, ticketId: source.sourceTicketId, ref: source.ref }));
          ticket.changeLog.push({ id: id(), kind: 'answer', actor: 'project_context', questionId: question.id, text: question.answer, previousText: '', sources: question.answerSources, at: now(), version: ticket.changeVersion });
        }
        if (proposal.questionAnswers?.length && ticket.condition === 'needs_input') ticket.condition = ticket.questions.some(q=>!q.answer) ? 'needs_input' : '';
        if (proposal.action === 'resume' && ticket.questions.some(q => !q.answer)) throw fail('Answer the remaining questions before resuming.');
        if (proposal.action === 'reopen' || proposal.action === 'authorize' && proposal.phaseId) {
          const index = ticket.phases.findIndex(phase => phase.id === proposal.phaseId && phase.status === 'completed');
          if (index < 0) throw fail('The proposed completed phase is no longer available to reopen.');
          for (const phase of ticket.phases.slice(index)) { phase.status = 'pending'; phase.evidence = ''; }
          if(ticket.liveConfirmation) ticket.liveConfirmation.status='awaiting_build';
          ticket.status = 'ready'; ticket.condition = 'changes_requested';
        }
        if (proposal.action === 'revise') {
          ticket.revisionHistory = [...(ticket.revisionHistory ?? []), ticketBaseline(ticket, now(), review.runId)];
          ticket.title = text(proposal.revision.title, 'Title', 200, true);
          ticket.requirements = text(proposal.revision.requirements, 'Requirements'); ticket.acceptance = text(proposal.revision.acceptance, 'Acceptance');
          ticket.phases = normalizePhases(proposal.revision.phases); ticket.revision++; if(ticket.liveConfirmation)ticket.liveConfirmation.status='awaiting_build'; ticket.status = 'inbox'; ticket.condition = '';
        }
        if (proposal.action === 'follow_up') {
          review.createdTicketIds = proposal.tickets.map(draft => {
            const followUp = store.newTicket(project, { ...draft, provider: allowedProviders(ticket.workspace).includes(ticket.provider) ? ticket.provider : null });
            return store.put('tickets', { ...followUp, originTicketId: ticket.id, originReviewId: review.id }).id;
          });
        }
        if (proposal.action === 'ready_for_review') {
          assertLiveConfirmed(ticket,store.get('projects',ticket.projectId));
          assertUnblocked(ticket, store.all('tickets'));
          if (!ticket.phases.every(phase => phase.status === 'completed') || ticket.questions.some(q => !q.answer)) throw fail('Complete every phase and resolve questions before final review.');
          ticket.status = 'review'; ticket.condition = '';
        }
        if (proposal.action === 'authorize') {
          if(hasActive()||maintenance)throw fail('Finish active work before approving a new project permission.',409);
          if(ticket.status==='done'||!ticket.phases.some(p=>p.status!=='completed'))throw fail('Peyton must identify which completed phase needs more work. Request a fresh review.',409);
          if(ticket.questions.some(q=>!q.answer&&!permissionAdministrationQuestion(q.question)))throw fail('Answer the remaining questions before approving and starting work.');
          const permission=grantPermission(project,{...proposal.permissionRequest,approve:true});
          permission.sourceTicketId=ticket.id;permission.sourceReviewId=review.id;
          project.permissions=[...(project.permissions??[]),permission];project.updatedAt=now();
          store.put('projects',project);review.approvedPermissionId=permission.id;
          for(const question of ticket.questions.filter(q=>!q.answer&&permissionAdministrationQuestion(q.question))){
            question.answer=`Peyton checked its saved project permissions and saved this owner-approved permission: ${permission.resource} — ${permission.actions.join(', ')}. Limits: ${permission.limits} No other actions were authorized by this approval.`;
            question.answeredAt=now();question.answerOrigin='project_permissions';question.answerPermissionId=permission.id;question.answerReviewId=review.id;
            ticket.changeLog.push({id:id(),kind:'answer',actor:'project_permissions',questionId:question.id,text:question.answer,previousText:'',at:now(),version:ticket.changeVersion});
          }

          ticket.condition='';ticket.status='ready';
        }
        if (proposal.action === 'resume') { ticket.condition = ''; if (ticket.status !== 'done') ticket.status = ticket.phases.every(p => p.status === 'completed') ? 'review' : 'ready'; }
        const questions = proposal.questions.map(question => ({ id: id(), question, answer: '', runId: review.runId, createdAt: now() }));
        ticket.questions.push(...questions);
        if (proposal.questions.length) ticket.condition = 'needs_input';
        review.status = 'applied';
        // Older clients offered only one "review note" box for a single proposed question.
        const answers = body.clarificationAnswers ?? (proposal.action==='clarify' && questions.length===1 && feedback ? [feedback] : null);
        if (answers) {
          for (const [index,answer] of answers.entries()) {
            const question=questions[index];question.answer=text(answer,'Your answer',10000,true);question.answeredAt=now();
            recordChange(ticket,{kind:'answer',actor:'review_response',questionId:question.id,text:question.answer,previousText:''});
          }
          answeredClarifications=true;
          ticket.condition=ticket.questions.some(q=>!q.answer)?'needs_input':'';
        }
      } else review.status = 'dismissed';
      review.resolvedAt = now(); review.resolution = resolution;
      review.feedback = feedback;
      if (feedback && !(answeredClarifications && body.clarificationAnswers===undefined)) {
        const note={id:id(),text:feedback,supersedes:null,source:'decision_review',sourceReviewId:review.id,createdAt:now()};
        ticket.notes.push(note);recordChange(ticket,{kind:'decision',actor:'review_response',noteId:note.id,text:feedback,supersedes:null});
      }
      ticket.updatedAt = now();
      store.put('tickets', ticket);
      if (resolution === 'approve' && ['resume','reopen','authorize'].includes(review.proposal.action)) {
        const job = queue.continueAfterDecision(ticket.id,review.id);
        if (job) review.continuationQueueId = job.id;
      }
      return store.put('tickets', ticket);
    });
    const blockedRecovery=path.match(/^\/api\/runs\/([^/]+)\/recover-blocked$/);
    if(method==='POST'&&blockedRecovery){
      if(hasActive())throw fail('Wait for active work before recovering saved evidence.',409);
      const run=store.get('runs',blockedRecovery[1]),ticket=store.get('tickets',run.ticketId),project=store.get('projects',run.projectId);
      const latest=store.all('runs').filter(r=>r.ticketId===ticket.id&&r.type==='execute').at(-1);
      if(run.type!=='execute'||run.status!=='failed'||run.error!=='Worker returned an invalid execution result.'||latest?.id!==run.id||ticket.revision!==run.revision||ticket.status==='done'||!ticket.phases.some(p=>p.id===run.phaseId&&p.status==='pending'))throw fail('This saved failure is no longer current or cannot be safely recovered.',409);
      const signature=JSON.stringify(ticket),path=join(dataDir,'runs',run.id,'result.json'),info=await stat(path);
      if(!info.isFile()||info.size>1000000)throw fail('Saved response is unavailable or too large.');
      const raw=JSON.parse(await readFile(path,'utf8'));
      if(raw.outcome!=='needs_input'||raw.questions?.length!==0||raw.permissionRequest)throw fail('No safe missing-question blocker repair was found.',409);
      const result=validateResult(raw,'execute'),evidence=await evidenceFingerprint(project);
      if(result.outcome!=='blocked'||hasActive()||JSON.stringify(store.get('tickets',ticket.id))!==signature)throw fail('The ticket changed while recovering saved evidence.',409);
      return store.atomic(()=>{
        const recovery={kind:'missing_request',at:now(),previousStatus:run.status,previousError:run.error,originalResponse:'result.json',noWorkerCall:true};
        store.put('runs',{...run,status:'succeeded',error:'',result,recovery});
        ticket.condition='blocked';ticket.status='ready';ticket.executionBlocker={...result.blocker,runId:run.id,phaseId:run.phaseId,revision:ticket.revision,at:now(),fingerprint:workflowState(ticket,project,evidence)};ticket.updatedAt=now();
        store.put('tickets',ticket);
        for(const job of queue.list().filter(j=>j.ticketId===ticket.id&&!['completed','cancelled'].includes(j.status)))store.put('queue',{...job,status:'paused',reason:'Blocked on Peyton: '+result.blocker.reason,activeRunId:null});
        return{run:store.get('runs',run.id),ticket};
      });
    }
    const decisionRecover = path.match(/^\/api\/tickets\/([^/]+)\/decision-reviews\/([^/]+)\/recover$/);
    if(method==='POST' && decisionRecover){
      const ticket=store.get('tickets',decisionRecover[1]),project=store.get('projects',ticket.projectId);
      const review=ticket.decisionReviews?.find(r=>r.id===decisionRecover[2]);
      if(findRun(ticket.id)||!review||review.status!=='failed'||review.version!==ticket.changeVersion)throw fail('This failed review is no longer current. Refresh the ticket.',409);
      const signature=decisionSignature(ticket,project,knowledgeFor(project,ticket).context.digest);
      if(review.signature!==signature)throw fail('The ticket or project changed. Request a fresh review.',409);
      const run=store.get('runs',review.runId);
      if(run.type!=='decision'||run.ticketId!==ticket.id||run.status!=='failed'||!run.error.startsWith('Peyton returned an invalid decision review'))throw fail('This failure cannot be recovered from a saved response. Request a fresh review.',409);
      const path=join(dataDir,'runs',run.id,'result.json'),info=await stat(path);if(!info.isFile()||info.size>1000000)throw fail('Saved response is unavailable or too large.');
      const {proposal,repairs}=prepareDecision(JSON.parse(await readFile(path,'utf8')));
      if(!repairs.length)throw fail('No safe format repair was found. Request a fresh review.');
      const fresh=store.get('tickets',ticket.id);
      if(findRun(ticket.id)||JSON.stringify(fresh)!==JSON.stringify(ticket)||decisionSignature(fresh,store.get('projects',project.id),knowledgeFor(store.get('projects',project.id),fresh).context.digest)!==signature)throw fail('The ticket changed while recovering the response. Refresh first.',409);
      Object.assign(review,{status:'ready',proposal,error:'',endedAt:now(),recovery:{sourceRunId:run.id,kind:'phase_labels',fields:repairs,at:now()}});
      ticket.updatedAt=now();return store.put('tickets',ticket);
    }
    const decisionRetry = path.match(/^\/api\/tickets\/([^/]+)\/decision-reviews\/([^/]+)\/retry$/);
    if (method === 'POST' && decisionRetry) return store.atomic(() => {
      const ticket = store.get('tickets', decisionRetry[1]);
      if (findRun(ticket.id)) throw fail('Wait for the active run before requesting another assessment.', 409);
      const review = ticket.decisionReviews?.find(review => review.id === decisionRetry[2]);
      if (!review || !['ready', 'failed', 'interrupted', 'awaiting_provider'].includes(review.status) || review.version !== ticket.changeVersion) throw fail('This review is not available for retry.', 409);
      review.status = 'superseded';
      ticket.decisionReviews.push({ id: id(), version: ticket.changeVersion, status: 'pending', createdAt: now(), runId: null, error: '', proposal: null });
      ticket.updatedAt = now(); return store.put('tickets', ticket);
    });
    const reviewMatch = path.match(/^\/api\/tickets\/([^/]+)\/review$/);
    if (method === 'POST' && reviewMatch) return store.atomic(() => {
      const ticket = store.get('tickets', reviewMatch[1]);
      if (findRun(ticket.id)) throw fail('Finish or cancel the active run before reviewing its deliverables.', 409);
      if (body.revision !== ticket.revision || body.expectedUpdatedAt !== ticket.updatedAt) throw fail('This ticket changed while you were reviewing it. Refresh the review before deciding.', 409);
      const decision = choice(body.decision, ['accept', 'request_changes'], 'review decision');
      const feedback = text(body.feedback ?? '', 'Review feedback', 10000, decision === 'request_changes');
      if (reviewUnresolved(ticket)) throw fail('Resolve Peyton’s pending decision review before accepting or reopening work.', 409);
      if (ticket.questions.some(question => !question.answer)) throw fail('Resolve open questions before accepting or reopening a completed phase.');
      let phaseId = null;
      if (decision === 'accept') {
        assertLiveConfirmed(ticket,store.get('projects',ticket.projectId));
        assertUnblocked(ticket, store.all('tickets'));
        if (ticket.status !== 'review' || !ticket.phases.every(phase => phase.status === 'completed')) throw fail('Complete every phase and move the ticket to Review before accepting.', 409);
        ticket.status = 'done'; ticket.condition = '';
      } else {
        assertStablePrerequisite(ticket);
        if (!['review', 'done', 'ready'].includes(ticket.status)) throw fail('There is no completed work ready for a change request.', 409);
        const restart=body.phaseId ? ticket.phases.find(p=>p.id===body.phaseId&&p.status==='completed') : ticket.phases.find(p=>/^build$/i.test(p.name.trim())&&p.status==='completed')??ticket.phases.find(p=>p.status==='completed');
        const index = ticket.phases.findIndex(phase => phase.id === restart?.id);
        if (index < 0) throw fail('Choose a completed phase to reopen.');
        phaseId = ticket.phases[index].id;
        for (const phase of ticket.phases.slice(index)) { phase.status = 'pending'; phase.evidence = ''; }
          if(ticket.liveConfirmation) ticket.liveConfirmation.status='awaiting_build';
        ticket.status = 'ready'; ticket.condition = 'changes_requested';
        ticket.notes.push({ id: id(), text: feedback, source: 'review', screenshotIds: selectedScreenshots(ticket).map(s=>s.id), phaseName: ticket.phases[index].name, createdAt: now() });
      }
      ticket.reviews = [...(ticket.reviews ?? []), { id: id(), decision, feedback, screenshotIds: selectedScreenshots(ticket).map(s=>s.id), phaseId, revision: ticket.revision, runIds: store.all('runs').filter(run => run.ticketId === ticket.id && run.revision === ticket.revision).map(run => run.id), at: now() }];
      ticket.updatedAt = new Date(Math.max(Date.now(),Date.parse(ticket.updatedAt||ticket.createdAt)+1)).toISOString();
      store.put('tickets', ticket);
      if(decision==='request_changes')ticket.reviews.at(-1).restartQueueId=queue.restartAfterReview(ticket.id,ticket.reviews.at(-1).id).id;
      return store.put('tickets', ticket);
    });
    if (method === 'POST' && path === '/api/provider-policies') {
      if (hasActive()) throw fail('Finish or cancel the active run before changing provider permissions.', 409);
      const policies = {};
      for (const workspace of ['work', 'personal']) {
        const values = body[workspace];
        if (!Array.isArray(values) || values.length > 2 || new Set(values).size !== values.length || values.some(provider => !['codex', 'deepseek'].includes(provider))) throw fail('Choose supported providers separately for Work and Personal.');
        policies[workspace] = [...values];
      }
      store.atomic(() => { for (const workspace of ['work', 'personal']) store.put('workspace_policies', { id: workspace, providers: policies[workspace] }); });
      return { providerPolicies: policies };
    }
    if (method === 'POST' && path === '/api/connections/context7') {
      await settings;
      if (hasActive() || context7.busy) throw fail('Finish active work before changing Context7 settings.', 409);
      await (await settings).saveContext7(body); return context7.status();
    }
    if (method === 'POST' && path === '/api/context7/policies') {
      await settings;
      if (hasActive()) throw fail('Finish active work before changing Context7 permissions.', 409);
      return context7.savePolicies(body);
    }
    if (method === 'POST' && path === '/api/context7/clear') { await settings; return context7.clear(); }
    const docsMatch = path.match(/^\/api\/projects\/([^/]+)\/documentation$/);
    if (method === 'POST' && docsMatch) {
      await settings;
      if (hasActive()) throw fail('Finish active work before fetching project documentation.', 409);
      const project = store.get('projects', docsMatch[1]);
      const documents = await context7.lookup(project.workspace, project.documentation);
      return { documents, message: `${documents.length} documentation excerpt(s) ready for future runs. ${documents.filter(d => d.cache === 'miss').length} external request(s).` };
    }
    if (method === 'POST' && path === '/api/connections/deepseek') return (await settings).save(body);
    if (method === 'POST' && path === '/api/connections/deepseek/check') return (await settings).check();
    if (method === 'POST' && path === '/api/connections/codex/check') { connectionAt = 0; connection = null; return (await connections()).codex; }
    if (method === 'GET' && path === '/api/icloud') { await cloud.checkDrive(); return cloud.status(); }
    if (method === 'POST' && path === '/api/icloud') return cloud.configure(body);
    if (method === 'POST' && path === '/api/icloud/scan') return cloud.scan();
    if (method === 'POST' && path === '/api/icloud/backup') return cloud.backupNow();
    if (method === 'GET' && path === '/api/icloud/template') return Buffer.from(captureTemplate);
    if (method === 'GET' && path === '/api/backups') return { backups: await backups.list() };
    if (method === 'POST' && path === '/api/backups') return maintain(() => backups.save());
    if (method === 'POST' && path === '/api/backups/preview') return backups.preview(body.backup);
    if (method === 'POST' && path === '/api/backups/restore') {
      if (body.confirm !== true) throw fail('Confirm that this backup should replace the current workspace.');
      return maintain(() => backups.restore(body.token));
    }
    const backupMatch = path.match(/^\/api\/backups\/([a-f0-9-]{36})\/download$/i);
    if (method === 'GET' && backupMatch) return backups.read(backupMatch[1]);
    if (method === 'POST' && path === '/api/projects') {
      const path = await projectPath(body.path);
      return store.put('projects', { id: id(), name: text(body.name, 'Project name', 100, true), workspace: choice(body.workspace, ['work', 'personal'], 'workspace'), brief: text(body.brief ?? '', 'Project brief'), context: projectContext(body.context), decisions: [], path, folderAccess: folderGrant(null, path, body.folderAccess), testProfile: testProfile(body.testProfile), documentation: documentationPlan(body.documentation), createdAt: now(), updatedAt: now() });
    }
    let match = path.match(/^\/api\/projects\/([^/]+)$/);
    if (method === 'PATCH' && match) {
      const project = store.get('projects', match[1]);
      if (hasActive()) throw fail('Wait for the active run before editing project context.', 409);
      const updated = { ...project, name: text(body.name, 'Project name', 100, true), brief: text(body.brief ?? project.brief, 'Project brief'), context: projectContext(body.context ?? project.context), path: await projectPath(body.path ?? project.path), updatedAt: now() };
      updated.folderAccess = folderGrant(project, updated.path, body.folderAccess);
      updated.documentation = body.documentation === undefined ? project.documentation ?? [] : documentationPlan(body.documentation);
      updated.testProfile = body.testProfile === undefined ? project.testProfile : testProfile(body.testProfile);
      if (body.expectedUpdatedAt && body.expectedUpdatedAt !== (project.updatedAt ?? project.createdAt)) throw fail('Project context changed. Reload before saving.', 409);
      if (hasActive()) throw fail('Wait for the active run before editing project context.', 409);
      if (JSON.stringify(store.get('projects', project.id)) !== JSON.stringify(project)) throw fail('Project context changed. Reload before saving.', 409);
      return store.put('projects', updated);
    }
    const permissionMatch = path.match(/^\/api\/projects\/([^/]+)\/permissions(?:\/([^/]+))?$/);
    if(method==='POST' && permissionMatch){
      if(hasActive()||maintenance)throw fail('Finish active work before changing project permissions.',409);
      const project=store.get('projects',permissionMatch[1]);
      if(body.expectedUpdatedAt!==project.updatedAt)throw fail('Project changed. Reopen Project context before approving permissions.',409);
      const permissions=[...(project.permissions??[])];
      if(permissionMatch[2]){
        const grant=permissions.find(g=>g.id===permissionMatch[2]);
        if(!grant||grant.status!=='approved')throw fail('This permission is no longer active.',409);
        if(body.action!=='revoke')throw fail('Only revocation is supported for an existing permission. Approve a new entry to broaden it.');
        grant.status='revoked';grant.revokedAt=now();
      }else permissions.push(grantPermission(project,body));
      return store.put('projects',{...project,permissions,updatedAt:now()});
    }
    const decisionMatch = path.match(/^\/api\/projects\/([^/]+)\/decisions$/);
    if (method === 'POST' && decisionMatch) {
      if (hasActive()) throw fail('Finish the active run before recording project decisions.', 409);
      const project = store.get('projects', decisionMatch[1]);
      const decisions = project.decisions ?? [];
      if (decisions.length >= 100) throw fail('This project has reached its limit of 100 decisions.');
      const supersedes = body.supersedes || null;
      if (supersedes && (!decisions.some(item => item.id === supersedes) || decisions.some(item => item.supersedes === supersedes))) throw fail('Choose a current decision to replace.');
      return store.put('projects', { ...project, decisions: [...decisions, { id: id(), text: text(body.text, 'Project decision', 4000, true), rationale: text(body.rationale ?? '', 'Rationale', 4000), supersedes, createdAt: now() }], updatedAt: now() });
    }
    if (method === 'POST' && path === '/api/tickets') {
      const project = store.get('projects', body.projectId);
      const provider = body.provider === null || body.provider === '' ? null : body.provider ?? allowedProviders(project.workspace)[0] ?? null;
      if (provider !== null) { choice(provider, ['codex', 'deepseek'], 'provider'); assertProvider(project.workspace, provider); }
      return store.atomic(() => {
        const ticket = store.newTicket(project, { ...body, phases: undefined, provider, captureId: null });
        if (body.phases !== undefined) ticket.phases = normalizePhases(body.phases);
        ticket.dependencies = validateDependencies(ticket, body.dependencies ?? [], store.all('tickets'));
        for (const phase of ticket.phases) if (phase.assignment?.provider && phase.assignment.provider !== 'manual') assertProvider(ticket.workspace, phase.assignment.provider);
        return store.put('tickets', ticket);
      });
    }
    const planningMatch = path.match(/^\/api\/tickets\/([^/]+)\/planning$/);
    if (method === 'POST' && planningMatch) return store.atomic(() => {
      const ticket = store.get('tickets', planningMatch[1]);
      if (ticket.baseline) throw fail('This ticket is baselined. Propose changes through Questions & decisions.', 409);
      if (findRun(ticket.id)) throw fail('Finish the run before editing the plan.', 409);
      assertStablePrerequisite(ticket);
      if (body.expectedUpdatedAt && body.expectedUpdatedAt !== ticket.updatedAt) throw fail('Ticket changed. Reload before saving the plan.', 409);
      if (body.dependencies !== undefined) ticket.dependencies = validateDependencies(ticket, body.dependencies, store.all('tickets'));
      if (body.assignments !== undefined) {
        if (!Array.isArray(body.assignments) || body.assignments.length > 8 || new Set(body.assignments.map(item => item?.phaseId)).size !== body.assignments.length) throw fail('Invalid phase assignments.');
        for (const item of body.assignments) {
          const phase = ticket.phases.find(phase => phase.id === item?.phaseId);
          if (!phase) throw fail('Phase not found.');
          const value = assignment(item);
          if (phase.status === 'completed' && JSON.stringify(value) !== JSON.stringify(assignment(phase.assignment))) throw fail('Reopen completed work before changing its assignment.');
          if (value.provider && value.provider !== 'manual') assertProvider(ticket.workspace, value.provider);
          phase.assignment = value;
        }
      }
      ticket.updatedAt = now();
      return store.put('tickets', ticket);
    });
    match = path.match(/^\/api\/tickets\/([^/]+)$/);
    if (method === 'PATCH' && match) {
      const ticket = store.get('tickets', match[1]);
      if (ticket.baseline) throw fail('This ticket is baselined. Propose changes through Questions & decisions.', 409);
      if (findRun(ticket.id)) throw fail('Cancel or finish the run before editing this ticket.', 409);
      assertStablePrerequisite(ticket);
      const updated = { ...ticket };
      if (body.expectedUpdatedAt && body.expectedUpdatedAt !== ticket.updatedAt) throw fail('Ticket changed. Reload before saving.', 409);
      for (const [field, max] of [['title', 200], ['requirements', 20000], ['acceptance', 20000]]) {
        if (body[field] !== undefined) updated[field] = text(body[field], field, max, field === 'title');
      }
      if (body.priority !== undefined) updated.priority = choice(body.priority, ['low', 'medium', 'high'], 'priority');
      if (body.provider !== undefined) {
        updated.provider = body.provider === '' || body.provider === null ? null : choice(body.provider, ['codex', 'deepseek'], 'provider');
        if (updated.provider !== null && updated.provider !== ticket.provider) assertProvider(ticket.workspace, updated.provider);
      }
      const changed = updated.requirements !== ticket.requirements || updated.acceptance !== ticket.acceptance || body.phases !== undefined;
      if (changed) {
        updated.revision++;
        updated.phases = normalizePhases(body.phases ?? ticket.phases);
        if (body.phases !== undefined) for (const phase of updated.phases) if (phase.assignment.provider && phase.assignment.provider !== 'manual') assertProvider(ticket.workspace, phase.assignment.provider);
        updated.status = 'inbox'; updated.condition = '';
      }
      if (body.status !== undefined) {
        const status = choice(body.status, statuses, 'status');
        if (['review', 'done'].includes(status)) assertUnblocked(updated, store.all('tickets'));
        if (status === 'in_progress') throw fail('Start a phase to move a ticket into progress.');
        if (['done', 'review'].includes(status) && !updated.phases.every(p => p.status === 'completed')) throw fail('Complete all phases before review or acceptance.');
        updated.status = status;
        if (['done','review'].includes(status)) assertLiveConfirmed(ticket,store.get('projects',ticket.projectId));
        if (status === 'done' && ticket.status !== 'done') updated.reviews = [...(updated.reviews ?? []), { id: id(), decision: 'accept', feedback: 'Accepted through the ticket status control.', phaseId: null, revision: updated.revision, runIds: [], at: now() }];
      }
      updated.updatedAt = now();
      return store.put('tickets', updated);
    }
    const answerBatch=path.match(/^\/api\/tickets\/([^/]+)\/answers$/);
    if(method==='POST'&&answerBatch)return store.atomic(()=>{
      const ticket=store.get('tickets',answerBatch[1]);
      if(!Array.isArray(body.answers)||!body.answers.length||body.answers.length>100||new Set(body.answers.map(a=>a.questionId)).size!==body.answers.length)throw fail('Provide 1–100 distinct question answers.');
      const changes=body.answers.map(a=>{const question=ticket.questions.find(q=>q.id===a.questionId);if(!question)throw fail('Question no longer exists. Refresh the ticket.',409);if(a.expectedAnswer!==question.answer)throw fail('An answer changed. Refresh before saving.',409);return{question,answer:text(a.answer,'Answer',10000,true)}});
      for(const{question,answer}of changes){if(question.answer===answer)continue;recordChange(ticket,{kind:'answer',questionId:question.id,text:answer,previousText:question.answer||''});question.answer=answer;question.answeredAt=now();delete question.answerSources;delete question.answerOrigin;delete question.answerReviewId;}
      ticket.condition=ticket.questions.some(q=>!q.answer)?'needs_input':'';return store.put('tickets',ticket);
    });
    match = path.match(/^\/api\/tickets\/([^/]+)\/questions\/([^/]+)$/);
    if (method === 'POST' && match) {
      const ticket = store.get('tickets', match[1]);
      const question = ticket.questions.find(q => q.id === match[2]);
      if (!question) throw fail('Question not found.', 404);
      if (body.expectedAnswer !== undefined && body.expectedAnswer !== question.answer) throw fail('This answer changed. Refresh before correcting it.', 409);
      const answer = text(body.answer, 'Answer', 10000, true);
      if(question.answer===answer)return ticket;
      recordChange(ticket, { kind: 'answer', questionId: question.id, text: answer, previousText: question.answer || '' });
      question.answer = answer; question.answeredAt = now(); delete question.answerSources; delete question.answerOrigin; delete question.answerReviewId;
      ticket.condition = ticket.questions.some(q => !q.answer) ? 'needs_input' : '';
      ticket.updatedAt = now();
      return store.put('tickets', ticket);
    }
    match = path.match(/^\/api\/tickets\/([^/]+)\/live-confirmation$/);
    if(method==='POST' && match){
      const ticket=store.get('tickets',match[1]),project=store.get('projects',ticket.projectId),original=JSON.stringify(ticket);
      if(findRun(ticket.id))throw fail('Wait for this ticket’s current run to finish.',409);
      if(body.action==='configure'){
        if(ticket.liveConfirmation)throw fail('Live confirmation is already configured.',409);
        bundleIdentity(project,body.bundle);
        ticket.liveConfirmation={bundle:body.bundle,status:'awaiting_build',history:[]};
        ticket.changeLog=[...(ticket.changeLog??[]),{id:id(),kind:'decision',actor:'live_confirmation_policy',version:ticket.changeVersion??0,text:'Require owner confirmation of real Gmail Inbox loading and Refresh on the exact tested bundle; mocks and Offline Demo do not satisfy this gate.',at:now()}];
        const phase=ticket.phases.find(p=>p.status!=='completed')??ticket.phases.at(-1);
        const pendingTicket={...ticket,phases:ticket.phases.map(p=>p.id===phase?.id?{...p,status:'pending',evidence:''}:p)};
        const evidence=phase&&/^(?:(?:automated |local )?(?:verify|verification|tests?|testing|qa))$/i.test(phase.name)?await currentVerification(project,pendingTicket,phase,store.all('runs').filter(r=>r.type!=='execute'||r.phaseId!==phase.id)):null;
        if(evidence){
          phase.status='pending';phase.evidence='';
          for(const key of body.replaceQuestionIds??[]){const q=ticket.questions.find(q=>q.id===key&&!q.answer);if(!q)throw fail('The question changed. Refresh first.',409);q.answer='Superseded by the exact-build real Gmail confirmation gate. No Offline Demo observation is claimed.';q.answerOrigin='workflow';q.answeredAt=now();}
          armLiveConfirmation(ticket,project,evidence.id,phase);
        }else if(ticket.phases.every(p=>p.status==='completed')){ticket.phases.at(-1).status='pending';ticket.phases.at(-1).evidence='';ticket.status='ready';ticket.condition='';}
      }else{
        const gate=ticket.liveConfirmation;
        if(!gate||!['awaiting_confirmation','artifact_unavailable','confirmed'].includes(gate.status))throw fail('Finish Build and Verify before live confirmation.',409);
        if(body.action==='reverify'){
          ticket.phases.at(-1).status='pending';ticket.phases.at(-1).evidence='';gate.status='awaiting_build';ticket.status='ready';ticket.condition='';
          recordChange(ticket,{kind:'decision',text:'Re-verify the current app bundle once, then wait for exact-build real Gmail confirmation. Do not rerun Build without a demonstrated defect.'});
        }else{
          if(gate.status!=='awaiting_confirmation'||gate.revision!==ticket.revision)throw fail('This live confirmation is no longer current.',409);
          const artifact=bundleIdentity(project,gate.bundle);
          if(body.sha256!==gate.artifact.sha256||artifact.sha256!==gate.artifact.sha256)throw fail('The app bundle changed. Use Re-verify current build before confirming.',409);
          if(body.observedBuild!==gate.artifact.label)throw fail('Enter the exact version and build shown in the app.',409);
          if(!['yes','no'].includes(body.inbox)||!['yes','no'].includes(body.refresh))throw fail('Report both Inbox loading and Refresh.');
          const passed=body.inbox==='yes'&&body.refresh==='yes';
          if(!passed&&!text(body.feedback??'','What failed',2000,true))throw fail('Describe what failed.');
          const observation={artifact:gate.artifact,inbox:body.inbox,refresh:body.refresh,feedback:text(body.feedback??'','Observation',2000),revision:ticket.revision,at:now(),source:'owner'};
          gate.history.push(observation);if(passed&&gate.phaseId){const phase=ticket.phases.find(p=>p.id===gate.phaseId);if(phase){phase.status='completed';phase.evidence=`Automated checks plus owner-confirmed real Inbox and Refresh on ${artifact.label}; bundle ${artifact.sha256}.`;}}gate.status=passed?'confirmed':'failed';ticket.condition=passed?'':'needs_input';
          if(!passed){for(const phase of ticket.phases){phase.status='pending';phase.evidence='';}ticket.status='ready';}
          const message=passed?`Owner confirmed real Gmail Inbox loading and Refresh on ${artifact.label}. This is live owner-reported evidence for bundle ${artifact.sha256}; final acceptance remains separate.`:`Owner reports live Gmail failure on ${artifact.label}: Inbox ${body.inbox}, Refresh ${body.refresh}. ${observation.feedback} Investigate this new evidence; passing mocks did not verify recovery.`;
          ticket.notes.push({id:id(),text:message,source:'live_confirmation',createdAt:now()});recordChange(ticket,{kind:'answer',actor:'live_confirmation',text:message});
        }
      }
      if(findRun(ticket.id)||JSON.stringify(store.get('tickets',ticket.id))!==original)throw fail('Ticket changed. Refresh first.',409);
      ticket.updatedAt=now();const saved=store.put('tickets',ticket);queue.kick();return saved;
    }
    match = path.match(/^\/api\/tickets\/([^/]+)\/notes$/);
    if (method === 'POST' && match) {
      const ticket = store.get('tickets', match[1]);
      const value = text(body.text, 'Decision', 10000, true);
      if (body.supersedes && (!ticket.notes.some(note => note.id === body.supersedes) || ticket.notes.some(note => note.supersedes === body.supersedes))) throw fail('Decision to replace was not found.');
      if(!body.supersedes&&ticket.notes.some(n=>n.text===value&&!ticket.notes.some(other=>other.supersedes===n.id)))return ticket;
      const note = { id: id(), text: value, supersedes: body.supersedes || null, createdAt: now() };
      ticket.notes.push(note);
      recordChange(ticket, { kind: 'decision', noteId: note.id, text: value, supersedes: note.supersedes });
      ticket.updatedAt = now();
      return store.put('tickets', ticket);
    }
    match = path.match(/^\/api\/tickets\/([^/]+)\/phases\/([^/]+)\/complete$/);
    if (method === 'POST' && match) {
      const ticket = store.get('tickets', match[1]);
      if(ticket.liveConfirmation&&['awaiting_confirmation','artifact_unavailable'].includes(ticket.liveConfirmation.status))throw fail('Use the exact-build live confirmation form to finish Verify.',409);
      if (reviewUnresolved(ticket)) throw fail('Resolve Peyton’s decision review before completing a phase.', 409);
      if (findRun(ticket.id)) throw fail('Wait for the run before changing phases.', 409);
      assertUnblocked(ticket, store.all('tickets'));
      if (ticket.questions.some(q => !q.answer)) throw fail('Answer the open questions first.');
      const phase = ticket.phases.find(p => p.status !== 'completed');
      if (!phase || phase.id !== match[2]) throw fail('Only the next incomplete phase can be completed.');
      ticket.baseline ??= ticketBaseline(ticket, now());
      phase.evidence = text(body.evidence, 'Completion evidence', 10000, true);
      phase.status = 'completed';
      ticket.status = ticket.phases.every(p => p.status === 'completed') ? 'review' : 'ready';
      ticket.condition = ''; armLiveConfirmation(ticket,store.get('projects',ticket.projectId),null); ticket.updatedAt = now();
      if (ticket.status === 'review') notifyUpdate({ key: `ticket:${ticket.id}:review:${ticket.revision}`, workspace: ticket.workspace, ticketId: ticket.id, kind: 'complete', title: 'Deliverables ready for review', message: ticket.title });
      return store.put('tickets', ticket);
    }
    const sharedKnowledge = path.match(/^\/api\/projects\/([^/]+)\/knowledge$/);
    if (method === 'GET' && sharedKnowledge) {
      const project = store.get('projects', sharedKnowledge[1]);
      const ticket = body.ticketId ? store.get('tickets', body.ticketId) : null;
      return knowledgeFor(project, ticket);
    }
    const ticketKnowledge = path.match(/^\/api\/tickets\/([^/]+)\/project-knowledge$/);
    if (method === 'GET' && ticketKnowledge) {
      const ticket = store.get('tickets', ticketKnowledge[1]);
      return knowledgeFor(store.get('projects', ticket.projectId), ticket);
    }
    const contextReview = path.match(/^\/api\/tickets\/([^/]+)\/context-review$/);
    if (method === 'POST' && contextReview) return store.atomic(() => {
      const ticket = store.get('tickets', contextReview[1]);
      if (ticket.decisionReviews?.some(review => ['pending', 'running'].includes(review.status))) throw fail('A decision assessment is already pending.', 409);
      const project=store.get('projects',ticket.projectId),checked=[];
      for(const question of ticket.questions.filter(q=>!q.answer&&permissionAdministrationQuestion(q.question))){
        const grants=activePermissions(project).map(({id,capability,resource,actions,limits})=>({id,capability,resource,actions,limits}));
        question.answer=`Peyton checked its own saved active project permissions at ${now()}. ${grants.length?`Currently approved operations: ${JSON.stringify(grants)}.`:'No additional project permissions are currently approved.'} Unlisted actions are not authorized. This is a saved-state check, not a new approval; the owner does not need to inspect settings.`;
        question.answeredAt=now();question.answerOrigin='project_permissions';checked.push(question);
      }
      recordChange(ticket, { kind: 'decision', actor: 'project_context', text: 'Review unresolved questions using authoritative current project.permissions and shared project knowledge. Resolve internal permission lookup questions through a specific authorize proposal when access is missing; Peyton will record the saved grant when the owner approves. Do not ask the owner to inspect or edit Peyton settings. Propose source-linked answers for other information already established in tickets. Leave genuinely new decisions unanswered; do not execute work.' });
      for(const question of checked){question.answerReviewId=ticket.decisionReviews.at(-1).id;ticket.changeLog.push({id:id(),kind:'answer',actor:'project_permissions',questionId:question.id,text:question.answer,previousText:'',at:question.answeredAt,version:ticket.changeVersion});}
      if(!ticket.questions.some(q=>!q.answer)&&ticket.condition==='needs_input')ticket.condition='';
      return store.put('tickets', ticket);
    });
    if (method === 'POST' && path === '/api/runs') return startRun(body);
    match = path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
    if (method === 'POST' && match) {
      const controller = active.get(match[1]);
      if (!controller) throw fail('This run is no longer active.', 409);
      controller.abort('Cancelled by you'); return { ok: true };
    }
    const draftRecommendationMatch = path.match(/^\/api\/runs\/([^/]+)\/draft-recommendations$/);
    if (method === 'POST' && draftRecommendationMatch) {
      const run = store.get('runs', draftRecommendationMatch[1]);
      const { project, drafts, ...preview } = await draftRecommendations(run, body.tickets ?? run.result?.tickets);
      return preview;
    }
    match = path.match(/^\/api\/runs\/([^/]+)\/import$/);
    if (method === 'POST' && match) {
      const source = store.get('runs', match[1]);
      let reviewed = null, reviewedAssignments = null;
      if (Array.isArray(body.tickets) && body.tickets.some(t => t?.assignments !== undefined)) {
        reviewed = await draftRecommendations(source, body.tickets);
        if (body.recommendationsFingerprint !== reviewed.fingerprint) throw fail('Drafts, project context, providers or models changed. Refresh recommendations before importing.', 409);
        reviewedAssignments = body.tickets.map((draft, index) => {
          if (!Array.isArray(draft.assignments) || draft.assignments.length !== reviewed.drafts[index].phases.length) throw fail('Review one assignment for each draft phase.');
          return draft.assignments.map(value => {
            const selected = assignment(value);
            if (!selected.provider) throw fail('Choose an explicit worker or manual assignment for each phase.');
            if (selected.provider !== 'manual') {
              assertProvider(reviewed.project.workspace, selected.provider);
              if (!reviewed.providers.includes(selected.provider)) throw fail('The selected worker is not connected. Refresh recommendations.', 409);
              if (selected.provider === 'codex') {
                const model = reviewed.models.find(m => m.model === selected.model);
                if (!model || !model.efforts.includes(selected.effort)) throw fail('Choose an available Codex model and supported effort.');
              }
            }
            return selected;
          });
        });
      }
      return store.atomic(() => {
        const run = store.get('runs', match[1]);
        if (run.type !== 'scope' || run.status !== 'succeeded') throw fail('Only successful scoping runs can be imported.');
        if (run.imported) throw fail('These tickets were already imported.', 409);
        const proposal = validateResult({ summary: run.result.summary, tickets: body.tickets }, 'scope');
        const project = store.get('projects', run.projectId);
        if (reviewed && JSON.stringify(project) !== JSON.stringify(reviewed.project)) throw fail('Project changed. Refresh draft recommendations.', 409);
        const tickets = proposal.tickets.map((t, index) => store.newTicket(project, { ...t, ...(reviewedAssignments ? { phases: t.phases.map((name, phaseIndex) => ({ name, assignment: reviewedAssignments[index][phaseIndex] })) } : {}), provider: allowedProviders(project.workspace).includes(run.provider) ? run.provider : null, captureId: null }));
        store.put('runs', { ...run, imported: true, importedTicketIds: tickets.map(t => t.id) });
        return { tickets };
      });
    }
    throw fail('Route not found.', 404);
  }
  const server = http.createServer((req, res) => requestContext.run({requestId:randomUUID()},async () => {
    const started=Date.now(),requestId=requestContext.getStore().requestId;
    res.setHeader('X-Peyton-Request-Id',requestId);
    res.once('finish',()=>{if(res.statusCode>=400 || !['/api/state','/api/desktop/status','/api/diagnostics'].includes(String(req.url).split('?')[0]))diagnostics.log(res.statusCode>=400?'request.failed':'request.finished',{requestId,route:diagnosticRoute(req.url),method:req.method,statusCode:res.statusCode,durationMs:Date.now()-started})});
    const send = (status, data, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
      res.end(Buffer.isBuffer(data) ? data : type.startsWith('application/json') ? JSON.stringify(data) : data);
    };
    try {
      const host = req.headers.host ?? '';
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw fail('Invalid host.', 403);
      if (req.headers.origin && ![`http://127.0.0.1:${server.address().port}`, `http://localhost:${server.address().port}`].includes(req.headers.origin)) throw fail('Cross-origin requests are not allowed.', 403);
      if (req.headers['sec-fetch-site'] === 'cross-site') throw fail('Cross-site requests are not allowed.', 403);
      const path = new URL(req.url, `http://${host}`).pathname;
      if (!path.startsWith('/api/')) {
        if (req.method !== 'GET') throw fail('Method not allowed.', 405);
        const files = { '/screenshots.js':['screenshots.js','text/javascript; charset=utf-8'], '/benchmarks.js':['benchmarks.js','text/javascript; charset=utf-8'], '/usage.js':['usage.js','text/javascript; charset=utf-8'], '/draft-review.js': ['draft-review.js', 'text/javascript; charset=utf-8'], '/ui-state.js': ['ui-state.js', 'text/javascript; charset=utf-8'], '/ticket-controls.js': ['ticket-controls.js', 'text/javascript; charset=utf-8'], '/capture-scope.js': ['capture-scope.js', 'text/javascript; charset=utf-8'], '/automation.js': ['automation.js', 'text/javascript; charset=utf-8'], '/progress.js': ['progress.js', 'text/javascript; charset=utf-8'], '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/trash.js': ['trash.js', 'text/javascript; charset=utf-8'], '/icloud.js': ['icloud.js', 'text/javascript; charset=utf-8'], '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'], '/planning.js': ['planning.js', 'text/javascript; charset=utf-8'], '/workflows.js': ['workflows.js', 'text/javascript; charset=utf-8'], '/run-status.js': ['run-status.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] };
        if (!files[path]) throw fail('File not found.', 404);
        return send(200, await readFile(join(root, 'public', files[path][0])), files[path][1]);
      }
      let body = {};
      if (!['GET', 'HEAD'].includes(req.method)) {
        if (req.headers['x-peyton-token'] !== csrf) throw fail('Reload Peyton and try again.', 403);
        if (!req.headers['content-type']?.startsWith('application/json')) throw fail('JSON body required.', 415);
        const chunks = []; let size = 0;
        const limit = path === '/api/backups/preview' ? 128 * 1024 * 1024 : /^\/api\/tickets\/[a-f0-9-]+\/screenshots$/.test(path) ? 3*1024*1024 : 250000;
        for await (const chunk of req) { size += chunk.length; if (size > limit) throw fail('Request is too large.', 413); chunks.push(chunk); }
        try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw fail('Invalid JSON.'); }
        if (!body || Array.isArray(body) || typeof body !== 'object') throw fail('JSON object required.');
      }
      if (path === '/api/icloud/template') res.setHeader('Content-Disposition', 'attachment; filename="peyton-idea-template.txt"');
      if (path === '/api/export') res.setHeader('Content-Disposition', 'attachment; filename="peyton-export.json"');
      if(path==='/api/diagnostics/download')res.setHeader('Content-Disposition','attachment; filename="peyton-diagnostics.jsonl"');
      const backupDownload = path.match(/^\/api\/backups\/([a-f0-9-]{36})\/download$/i);
      if (backupDownload) res.setHeader('Content-Disposition', `attachment; filename="peyton-${backupDownload[1]}.peyton-backup.json"`);
      const artifactDownload = path.match(/^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)\/download$/);
      if (artifactDownload && req.method === 'GET') {
        const artifact = store.get('runs', artifactDownload[1]).artifacts?.find(item => item.id === artifactDownload[2]);
        if (artifact) res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`);
      }
      const outputDownload = path.match(/^\/api\/runs\/([a-f0-9-]{36})\/output$/i);
      if (outputDownload) res.setHeader('Content-Disposition', `attachment; filename="peyton-${outputDownload[1]}.txt"`);
      const writing = !['GET', 'HEAD'].includes(req.method);
      if (writing) writesInFlight++;
      try { send(200, await api(req.method, path, body),path==='/api/diagnostics/download'?'application/x-ndjson; charset=utf-8':req.method==='GET'&&/^\/api\/tickets\/[^/]+\/screenshots\/[^/]+$/.test(path)?'image/png':'application/json; charset=utf-8'); } finally { if (writing) { writesInFlight--; kickDecisionReviews(); queue.kick(); } }
    } catch (error) { send(error.status ?? 500, { error: error.status ? error.message : 'Something went wrong. Check the local server terminal.' }); if (!error.status) console.error(error); }
  }));
  server.once('listening', () => { cloud.start(); kickDecisionReviews(); });
  async function close() {
    closing = true; clearInterval(reviewTimer); queue.close();
    for (const controller of active.values()) controller.abort('Peyton is shutting down');
    await new Promise(resolve => server.close(resolve));
    const deadline = Date.now() + 5000;
    while (active.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    await cloud.close();
    if (!active.size) store.close();
    backups.close();
    diagnostics.log('service.stopped',{build:buildInfo.build});await diagnostics.close();
    try { unlinkSync(lockPath); } catch { /* Already removed. */ }
  }
  return { server, store, cloud, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let app;
  try { app = createApp(); } catch (error) { console.error(error.message); process.exit(1); }
  const port = Number(process.env.PORT ?? 4310);
  app.server.listen(port, '127.0.0.1', () => console.log(`Peyton is ready at http://127.0.0.1:${app.server.address().port}`));
  app.server.on('error', async error => { console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. Set PORT in .env to use another port.` : error.message); await app.close(); process.exitCode = 1; });
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (stopping) return; stopping = true; await app.close(); });
}

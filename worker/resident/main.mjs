#!/usr/bin/env node
import http from 'node:http';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {localRequestStatus,resolveStoredRequest} from './reconcile.mjs';
import {configFromEnv,safeError} from './config.mjs';
import {Ledger} from './ledger.mjs';
import {SiteClient} from './site-client.mjs';
import {AIEngine,aiEnabled} from './ai-engine.mjs';
import {deterministicPass} from './deterministic.mjs';
import {RuntimeBudget,BudgetedSite,interruptibleSleep,isWorkerYield,yieldError} from './runtime-budget.mjs';
export class ResidentWorker{
 constructor(config,{site=new SiteClient(config),ledger=new Ledger(config.statePath,{secrets:[config.siteToken,config.openaiKey]}),fetchImpl=fetch,sleep,log=record=>process.stdout.write(JSON.stringify(record)+'\n'),clock,budgetFactory=options=>new RuntimeBudget(options)}={}){Object.assign(this,{config,site,ledger,fetchImpl,sleep,log,clock,budgetFactory});this.stopping=false;this.controller=new AbortController();this.state={mode:'resident-worker',status:'starting',startedAt:new Date().toISOString(),lastCycleAt:null,lastVerifiedAt:null,cycles:0,lastError:null,aiStatus:'not-started'};}
 health(){return {...this.state,ok:!['fatal','access-required'].includes(this.state.status),executionMode:this.config.freeOnly?'free-deterministic':'resident',aiKeyAvailable:!!this.config.openaiKey,pendingAiRequests:this.ledger.pending().length,accessRefresh:{automatic:false,requiredAction:'Refresh same-Site official service access in the trusted launcher when access is rejected. This standalone process cannot call get_site.'},verification:'Process heartbeat only; not proof of goal completion.'};}
 capabilities(){return {aiKeyAvailable:!!this.config.openaiKey,workerVersion:'resident-worker-v3',executionMode:this.config.freeOnly?'free-deterministic':'resident',aiStatus:this.state.aiStatus,accessRefreshSupported:false};}
 async collect(){
  if(!this.currentClaim.allowedActions?.write?.includes('/api/lab/cloud-pump')||
    this.pumpCalls&&!this.budget.pumpDocumentLimitSupported)return null;
  const body={maxSteps:12,...(this.budget.pumpDocumentLimitSupported?{maxDocuments:this.budget.remainingDocuments}:{})};
  this.pumpCalls++;
  const result=await this.activeSite.request('/api/lab/cloud-pump',body);
  this.budget.recordPump(result);
  if(result?.checkedAt&&this.currentClaim.allowedActions?.read?.includes('/api/lab/cloud-status')){
   const readback=await this.activeSite.request('/api/lab/cloud-status');
   if(readback?.pulse?.checkedAt!==result.checkedAt||readback.pulse.productiveSteps!==result.productiveSteps)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   this.ledger.meta('lastCollection',{checkedAt:result.checkedAt,productiveSteps:result.productiveSteps,verified:true});
  }
  return result;
 }
 async checkpoint(reason,{reclaim=false}={}){
  const previous=this.currentClaim;if(!previous?.runId)return null;
  let verified;
  try{verified=await this.activeSite.control('complete',{runId:previous.runId,actionReason:reason,capabilities:this.capabilities()},{maintenance:true,final:true,timeoutMs:10000});}
  catch(e){this.checkpointUncertain=true;throw e;}
  this.currentClaim=null;
  this.lastCheckpointAt=this.budget.clock();
  this.ledger.meta('lastVerified',{at:new Date().toISOString(),verification:verified});
  this.state.lastVerifiedAt=new Date().toISOString();
  if(reclaim){
   this.budget.check({write:true});
   const next=await this.activeSite.control('claim',{},{maintenance:true});
   if(!next.claimed)throw yieldError('WORKER_LEASE_LOST');
   // AIEngine and ResearchTools retain this object; replace its contents, not its identity.
   for(const key of Object.keys(previous))delete previous[key];
   Object.assign(previous,next);this.currentClaim=previous;
   this.heartbeatAt=this.budget.clock();
  }
  return verified;
 }
 async maintain(force=false){
  this.budget.check();
  if(!this.currentClaim)return;
  const time=this.budget.clock();
  // Begin well before four minutes, leaving time for the checkpoint HTTP request.
  if(time-this.lastCheckpointAt>=180000)await this.checkpoint('yield',{reclaim:true});
  if(time-this.reassessedAt>=300000){
   this.reassessedAt=time;
   const status=await this.activeSite.request('/api/research/continuation',undefined,{maintenance:true});
   const plan=await this.activeSite.request('/api/research/execution-plan',undefined,{maintenance:true});
   this.currentPlan=plan;
   this.ledger.meta('lastReassessment',{at:new Date().toISOString(),metrics:status.metrics,nextActions:status.nextActions,ready:plan?.counts?.ready});
   const active=status.execution?.activeRun;
   if(active&&active.id!==this.currentClaim.runId)throw yieldError('WORKER_LEASE_LOST');
   if(plan?.status==='paused'||plan?.status==='not-authorized')throw yieldError('WORKER_POLICY_CHANGED');
   if(plan?.counts?.ready===0)throw yieldError('WORKER_NO_WORK');
   if(Array.isArray(status.nextActions)&&status.nextActions.length&&status.nextActions.every(a=>a.kind==='inspect'))throw yieldError('WORKER_NO_WORK');
  }
  if(force||this.budget.clock()-this.heartbeatAt>45000){
   await this.activeSite.control('heartbeat',{runId:this.currentClaim.runId,capabilities:this.capabilities()},{maintenance:true});
   this.heartbeatAt=this.budget.clock();
  }
 }
 async cycle(){
  this.budget=this.budgetFactory({clock:this.clock,signal:this.controller.signal});
  this.activeSite=new BudgetedSite(this.site,this.budget,()=>this.maintain(),()=>this.currentClaim?.runId);
  this.currentClaim=null;this.checkpointUncertain=false;
  this.lastCheckpointAt=this.heartbeatAt=this.reassessedAt=this.budget.clock();
  this.state.lastCycleAt=new Date().toISOString();
  try{
   this.budget.check();
   const instructions=await this.activeSite.request('/api/lab/worker-instructions');
   this.pumpCalls=0;
   this.budget.documentLimit=Math.min(12,Math.max(0,Number.isInteger(instructions?.documents?.maxPerRun)?instructions.documents.maxPerRun:12));
   this.budget.pumpDocumentLimitSupported=instructions?.documents?.pumpLimitField==='maxDocuments';
   let plan=null;
   try{plan=await this.activeSite.request('/api/research/execution-plan');}
   catch(e){if(isWorkerYield(e)||e.message==='SITE_ACCESS_REQUIRED')throw e;}
   this.budget.configure(plan);this.currentPlan=plan; // One initial lookup; reassessments never reset this budget.
   if(plan?.status==='paused'||plan?.status==='not-authorized'||plan?.recommendedBudgetSeconds===0){this.state.status=plan.status==='paused'?'paused':'waiting';return {status:this.state.status};}
   const continuation=await this.activeSite.request('/api/research/continuation');
   this.ledger.meta('lastStartReadback',{at:new Date().toISOString(),metrics:continuation?.metrics,execution:continuation?.execution});
   const claim=await this.activeSite.control('claim',{});
   if(!claim.claimed){this.state.status=claim.paused?'paused':'waiting';return {status:this.state.status};}
   this.currentClaim={...claim};this.lastCheckpointAt=this.budget.clock();
   this.state.status='working';await this.maintain(true);
   let collection=await this.collect();
   await this.maintain();
   let deterministic=await deterministicPass({site:this.activeSite,claim:this.currentClaim,instructions,ledger:this.ledger});
   this.state.deterministic=deterministic.observations.map(({stage,status,verified,productive})=>({stage,status,verified,productive}));
   const actionable=(this.currentClaim.nextActions||[]).some(a=>['learning','reviews','documents','reports'].includes(a.kind)||a.kind==='search'&&this.currentClaim.aiPolicy?.webSearchEnabled===true),knownResponse=this.ledger.pending().some(r=>['polling','complete'].includes(r.state)&&r.response_id);
   const aiAllowed=!this.config.freeOnly&&aiEnabled(this.currentClaim.aiPolicy,this.config.openaiKey);
   let result={status:this.config.freeOnly?'free-mode-ai-disabled':!this.config.openaiKey?'ai-key-missing':aiAllowed?'no-analyst-work':'ai-not-authorized',writes:0};
   if(aiAllowed&&(actionable||knownResponse)){
    const engine=new AIEngine({site:this.activeSite,ledger:this.ledger,config:this.config,fetchImpl:this.fetchImpl,sleep:this.sleep,heartbeat:force=>this.maintain(force),runtime:this.budget});
    result=await engine.run(this.currentClaim,{instructions,nextActions:this.currentClaim.nextActions||[],collection,mandate:'Use original sources, supported provisional predictions, immutable historical cases, actual outcome comparisons, saved lessons, and independent same-Site readback. No trade/purchase/key/consent changes.'});
    if(result.writes>0)await deterministicPass({site:this.activeSite,claim:this.currentClaim,instructions,ledger:this.ledger,reportsOnly:true});
   }
   this.state.aiStatus=result.status;if(this.stopping)throw yieldError('WORKER_STOPPING');
   let productive=!!collection?.productiveSteps||result.writes>0||deterministic.writes>0;
   this.state.rounds=1;this.state.productiveRounds=Number(productive);
   // A completed AI run has already consumed its per-run turns. Continue only
   // server-owned free steps here; never restart the AI turn limit or submit an
   // uncertain request again. Each round includes independent verification.
   const aiYield=['ai-polling','uncertain-request-needs-review','ai-budget-needs-review'].includes(result.status)||result.reason;
   while(!aiYield&&productive&&this.currentPlan?.counts?.ready>0){
    await this.maintain();this.budget.check({write:true});
    collection=await this.collect();
    deterministic=await deterministicPass({site:this.activeSite,claim:this.currentClaim,instructions,ledger:this.ledger});
    this.state.deterministic=deterministic.observations.map(({stage,status,verified,productive})=>({stage,status,verified,productive}));
    productive=!!collection?.productiveSteps||deterministic.writes>0;
    this.state.rounds++;this.state.productiveRounds+=Number(productive);
    // No polling merely because the broad plan still lists analyst work that
    // this free process cannot perform or a provider is cooling down.
   }
   this.state.waitReason=!productive?'no-verified-progress':this.config.freeOnly?'analyst-ai-disabled-in-free-mode':result.status;
   const reason=result.reason==='budget'?'budget':result.status==='ai-polling'?'yield':result.status==='uncertain-request-needs-review'?'transient_error':!productive?'waiting':'yield';
   await this.checkpoint(reason);
   const readback=await this.activeSite.request('/api/research/continuation',undefined,{maintenance:true,final:true,timeoutMs:10000});
   this.ledger.meta('lastReadback',{at:new Date().toISOString(),metrics:readback.metrics,execution:readback.execution});
   this.state.lastError=null;this.state.status=reason==='waiting'?'waiting':'ready';this.state.cycles++;
   this.state.budget=this.budget.snapshot();
   this.log({event:'cycle_verified',cycles:this.state.cycles,aiStatus:this.state.aiStatus,budget:this.state.budget,goalCompleted:false});
   return {status:this.state.status,result};
  }catch(e){
   const code=safeError(e);this.state.lastError=code;
   this.state.status=code==='SITE_ACCESS_REQUIRED'||code==='AI_ACCESS_REQUIRED'?'access-required':isWorkerYield(e)?'waiting':'retry-wait';
   const hadClaim=!!this.currentClaim?.runId;
   if(hadClaim&&!this.checkpointUncertain)await this.checkpoint(code==='WORKER_BUDGET'?'budget':code==='WORKER_NO_WORK'?'waiting':'transient_error').catch(()=>{});
   if(hadClaim&&!this.checkpointUncertain&&!this.stopping)try{
    const readback=await this.activeSite.request('/api/research/continuation',undefined,{maintenance:true,final:true,timeoutMs:10000});
    this.ledger.meta('lastReadback',{at:new Date().toISOString(),metrics:readback?.metrics,execution:readback?.execution});
   }catch{}
   this.state.budget=this.budget.snapshot();
   this.log({event:'cycle_yield',code,budget:this.state.budget,goalCompleted:false});
   return {status:this.state.status,code};
  }
 }
 async run({once=false}={}){this.ledger.recover();while(!this.stopping){const result=await this.cycle();if(once||this.stopping)break;const seconds=result.status==='ready'?5:result.status==='access-required'?Math.max(300,this.config.idleSeconds):['AI_PROVIDER_WAIT','SITE_PROVIDER_WAIT'].includes(result.code)?900:this.config.idleSeconds;for(let elapsed=0;elapsed<seconds&&!this.stopping;elapsed++)await interruptibleSleep(1000,this.controller.signal,this.sleep).catch(e=>{if(!isWorkerYield(e))throw e;});}this.state.status='stopped';}
 stop(){this.stopping=true;this.controller.abort();}
}
export async function start(config,args=process.argv.slice(2)){
 if(args.includes('--status')||args.includes('--resolve-request')){const ledger=new Ledger(config?.statePath||path.resolve(process.env.WORKER_STATE_PATH||'resident-data/resident.sqlite'),{secrets:[config?.siteToken||process.env.SITE_SERVICE_BEARER,config?.openaiKey||process.env.OPENAI_API_KEY]});try{if(args.includes('--status')){if(args.length!==1)throw new Error('CLI_ARGUMENTS_INVALID');process.stdout.write(JSON.stringify(localRequestStatus(ledger))+'\n');return;}const at=args.indexOf('--resolve-request'),ri=args.indexOf('--response-id');if(at<0||ri<0||args.length!==4)throw new Error('CLI_ARGUMENTS_INVALID');const key=config?.openaiKey||process.env.OPENAI_API_KEY;if(!key||/[^\x21-\x7e]/.test(key))throw new Error('OPENAI_API_KEY_REQUIRED');const engine=new AIEngine({site:null,ledger,config:{openaiKey:key}});const result=await resolveStoredRequest(ledger,args[at+1],args[ri+1],{loadResponse:id=>engine.provider('/'+id)});process.stdout.write(JSON.stringify(result)+'\n');return;}finally{ledger.close();}}
 if(args.some(a=>!['--check','--once'].includes(a))||args.length>1)throw new Error('CLI_ARGUMENTS_INVALID');config=config||configFromEnv();if(args.includes('--check')){process.stdout.write(JSON.stringify({configurationValid:true,siteOrigin:config.origin,aiKeyProvided:!!config.openaiKey,credentialsPrinted:false})+'\n');return;}const worker=new ResidentWorker(config),server=http.createServer((req,res)=>{if(req.method!=='GET'||req.url!=='/health'){res.writeHead(404).end();return;}res.writeHead(worker.health().ok?200:503,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(worker.health()));});await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.healthPort,config.healthHost,resolve);});const stop=()=>worker.stop();process.once('SIGTERM',stop);process.once('SIGINT',stop);try{await worker.run({once:args.includes('--once')});}finally{server.closeAllConnections();server.close();worker.ledger.close();process.off('SIGTERM',stop);process.off('SIGINT',stop);}}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)start().catch(e=>{process.stderr.write(JSON.stringify({event:'startup_failed',code:safeError(e),credentialsPrinted:false})+'\n');process.exitCode=1;});

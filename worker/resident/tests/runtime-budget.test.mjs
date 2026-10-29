import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {RuntimeBudget,BudgetedSite} from '../runtime-budget.mjs';
import {ResidentWorker} from '../main.mjs';
import {SiteClient} from '../site-client.mjs';
import {AIEngine} from '../ai-engine.mjs';
import {Ledger} from '../ledger.mjs';
import {fetchOriginal} from '../original-fetch.mjs';
import {READ_PATHS,WRITE_PATHS} from '../config.mjs';

const config={origin:'https://site.example',siteToken:'fixture-site-secret',openaiKey:'fixture-ai-secret',statePath:':memory:',pollSeconds:1,idleSeconds:5};
const policy={enabled:true,aiEnabled:true,model:'explicit-model',externalUseAllowed:true,backgroundAiAuthorized:true,costAcknowledged:true,maxInputTokens:30000,maxOutputTokens:1000,inputUsdPerMillion:1,outputUsdPerMillion:2,maxRequestUsd:.1};
const permissions={read:[...READ_PATHS],write:[...WRITE_PATHS]};
const claim=id=>({claimed:true,runId:id,nextActions:[{kind:'reviews'}],allowedActions:permissions,aiPolicy:{...policy}});
const response=(id,output=[],status='completed')=>({id,status,output,usage:{input_tokens:20,output_tokens:10}});
const reportCall={type:'function_call',id:'fc_report',call_id:'report',name:'write_site',arguments:JSON.stringify({path:'/api/research/report-request',body:{dossierId:'a'.repeat(64)}})};
function fakeSite({onRequest=()=>null,onControl=()=>null}={}) {
 const requests=[],controls=[];
 return {origin:config.origin,queuedOriginals:new Map(),requests,controls,
  async request(path,body,options){requests.push({path,body,options});return await onRequest(path,body,options);},
  async control(name,body,options){controls.push({name,body,options});if(name==='ai-reserve')return {authorized:true,reservationId:body.requestId};return await onControl(name,body,options);}};
}

test('plan choices preserve the original clock and request count; invalid or failed plans stay conservative',()=>{
 let now=1000;const b=new RuntimeBudget({clock:()=>now});b.request();now+=30000;
 b.configure({recommendedBudgetSeconds:2700,maxCalls:180});
 assert.equal(b.startedAt,1000);assert.equal(b.calls,1);assert.equal(b.remainingMs,2670000);
 b.configure({recommendedBudgetSeconds:900,maxCalls:60});assert.equal(b.maxCalls,180);
 for(const value of [null,{}, {recommendedBudgetSeconds:2700,maxCalls:999}]){
  const fallback=new RuntimeBudget();fallback.configure(value);assert.equal(fallback.seconds,900);assert.equal(fallback.maxCalls,60);
 }
});

test('new writes stop early, all new work stops for the readback reserve, and controls cannot exceed the call cap',()=>{
 let now=0;const b=new RuntimeBudget({clock:()=>now});
 now=810000;assert.throws(()=>b.request({write:true}),/WORKER_BUDGET/);
 b.request();now=840000;assert.throws(()=>b.request(),/WORKER_BUDGET/);
 b.request({final:true,timeoutMs:10000});assert.equal(b.calls,2);
 const capped=new RuntimeBudget();for(let i=0;i<56;i++)capped.request();
 assert.throws(()=>capped.request(),/WORKER_BUDGET/);
 for(let i=0;i<4;i++)capped.request({final:true});
 assert.equal(capped.calls,60);assert.throws(()=>capped.request({final:true}),/WORKER_BUDGET/);
});

test('a transient plan lookup is attempted once and free collection uses 15 minutes / 60 requests',async()=>{
 const ledger=new Ledger(':memory:');let plans=0;
 const raw=fakeSite({onRequest:path=>{if(path.endsWith('execution-plan')){plans++;throw new Error('SITE_READ_TRANSIENT');}return path.endsWith('cloud-pump')?{productiveSteps:1}:{};},onControl:name=>name==='claim'?{...claim('first-run-id'),aiPolicy:{enabled:false}}:{checkpointed:true}});
 const worker=new ResidentWorker(config,{site:raw,ledger,log:()=>{}});
 const result=await worker.cycle();assert.equal(result.status,'ready');assert.equal(plans,1);
 assert.equal(worker.budget.seconds,900);assert.equal(worker.budget.maxCalls,60);assert.equal(worker.budget.calls,8);
 assert.equal(raw.requests.find(r=>r.path.endsWith('cloud-pump')).body.maxSteps,12);
 ledger.close();
});

test('a persisted checkpoint and new claim occur before four minutes without resetting time or calls',async()=>{
 let now=0,claims=0;const ledger=new Ledger(':memory:');
 const raw=fakeSite({onRequest:path=>{if(path.endsWith('execution-plan'))return {recommendedBudgetSeconds:1800,maxCalls:120};if(path.endsWith('cloud-pump')){now=185000;return {productiveSteps:1};}return {};},onControl:name=>name==='claim'?{...claim('run-id-'+(++claims)),aiPolicy:{enabled:false}}:{checkpointed:true}});
 const worker=new ResidentWorker(config,{site:raw,ledger,clock:()=>now,log:()=>{}});
 assert.equal((await worker.cycle()).status,'ready');
 assert.equal(claims,2);assert.equal(worker.budget.startedAt,0);assert.equal(worker.budget.calls,10);assert.equal(worker.budget.remainingMs,1615000);
 assert.deepEqual(raw.controls.filter(c=>c.name==='complete').map(c=>c.body.runId),['run-id-1','run-id-2']);
 ledger.close();
});

test('another runner acquiring the checkpoint gap prevents any further work',async()=>{
 let now=0,claims=0;const ledger=new Ledger(':memory:');
 const raw=fakeSite({onRequest:path=>{if(path.endsWith('cloud-pump')){now=185000;return {productiveSteps:1};}return {};},onControl:name=>name==='claim'?(++claims===1?claim('first-run-id'):{claimed:false,runId:'other-run-id'}):{checkpointed:true}});
 let paid=0;const worker=new ResidentWorker(config,{site:raw,ledger,clock:()=>now,fetchImpl:async()=>{paid++;throw new Error('must not submit');},log:()=>{}});
 const result=await worker.cycle();assert.equal(result.code,'WORKER_LEASE_LOST');assert.equal(result.status,'waiting');assert.equal(paid,0);
 assert.equal(raw.requests.filter(r=>r.body).length,1);assert.equal(raw.controls.filter(c=>c.name==='complete').length,1);
 ledger.close();
});

test('Site, provider and every redirected original request share one counter',async()=>{
 const b=new RuntimeBudget(),ledger=new Ledger(':memory:');const raw=fakeSite();const site=new BudgetedSite(raw,b);
 await site.request('/api/research/reports');await site.control('heartbeat',{runId:'a'});
 const engine=new AIEngine({site,ledger,config,runtime:b,fetchImpl:async()=>Response.json(response('resp_one'))});
 await engine.provider('/resp_one');
 let originals=0;
 const request=(_url,options,callback)=>{
  assert.equal(options.headers.Authorization,undefined);assert.equal(options.headers['OAI-Sites-Authorization'],undefined);
  const req=new EventEmitter();req.end=()=>queueMicrotask(()=>{
   const res=new EventEmitter();res.statusCode=++originals===1?302:200;res.headers=originals===1?{location:'https://issuer.example/final'}:{'content-type':'text/plain'};
   callback(res);if(originals===2)res.emit('data',Buffer.from('Actual readable original source.'));res.emit('end');
  });return req;
 };
 const out=await fetchOriginal('https://issuer.example/start',{budget:b,resolve:async()=>[{address:'8.8.8.8',family:4}],request});
 assert.equal(out.status,'read');assert.equal(originals,2);assert.equal(b.calls,5);ledger.close();
});

test('known provider responses survive a budget boundary and resume with GET, never another paid POST',async()=>{
 let now=0,posts=0,gets=0;const ledger=new Ledger(':memory:');
 const raw=fakeSite({onControl:()=>({saved:true})});const firstBudget=new RuntimeBudget({clock:()=>now});
 let site=new BudgetedSite(raw,firstBudget);
 const engine=new AIEngine({site,ledger,config,runtime:firstBudget,fetchImpl:async(_url,options)=>{assert.equal(options.method,'POST');posts++;now=840001;return Response.json(response('resp_known',[],'queued'));}});
 const out=await engine.run(claim('first-run-id'),{});assert.equal(out.status,'ai-polling');assert.equal(out.reason,'budget');
 assert.equal(ledger.pending()[0].state,'polling');assert.equal(ledger.pending()[0].response_id,'resp_known');
 site=new BudgetedSite(raw,new RuntimeBudget());
 const resumed=new AIEngine({site,ledger,config,runtime:site.budget,fetchImpl:async(_url,options)=>{assert.equal(options.method,'GET');gets++;return Response.json(response('resp_known'));}});
 assert.equal((await resumed.run(claim('next-run-id'),{})).status,'ai-turn-completed');
 assert.equal(posts,1);assert.equal(gets,1);assert.equal(ledger.pending().length,0);ledger.close();
});

test('a successful Site write is not replayed when its next AI turn waits for a new budget',async()=>{
 let now=0,posts=0,writes=0;const ledger=new Ledger(':memory:');
 const raw=fakeSite({onRequest:(_path,body)=>{if(body){writes++;now=840001;return {reportId:'b'.repeat(64)};}return {};},onControl:()=>({saved:true})});
 const first=new RuntimeBudget({clock:()=>now}),site=new BudgetedSite(raw,first);
 const engine=new AIEngine({site,ledger,config,runtime:first,fetchImpl:async()=>{posts++;return Response.json(response('resp_write',[reportCall]));}});
 assert.equal((await engine.run(claim('first-run-id'),{})).status,'ai-polling');
 assert.equal(writes,1);assert.equal(ledger.pending()[0].context.nextToolIndex,1);
 const nextSite=new BudgetedSite(raw,new RuntimeBudget());
 const next=new AIEngine({site:nextSite,ledger,config,runtime:nextSite.budget,fetchImpl:async(_url,options)=>{posts++;assert.ok(JSON.parse(options.body).input.some(i=>i.type==='function_call_output'&&i.call_id==='report'));return Response.json(response('resp_finish'));}});
 assert.equal((await next.run(claim('next-run-id'),{})).status,'ai-turn-completed');
 assert.equal(writes,1);assert.equal(posts,2);assert.equal(ledger.pending().length,0);ledger.close();
});

test('a reclaimed lease supplies the latest run ID and current delegated actions to AI controls and writes',async()=>{
 const b=new RuntimeBudget();let current=claim('first-run-id');
 const raw=fakeSite({onControl:()=>({saved:true})});
 const site=new BudgetedSite(raw,b,async()=>{current.runId='second-run-id';},()=>current.runId);
 await site.control('ai-settle',{runId:'first-run-id',requestId:'known-request',status:'in_progress'});
 assert.equal(raw.controls[0].body.runId,'second-run-id');
});

test('a changed AI authorization after reservation cannot submit a stale prepared paid request',async()=>{
 const ledger=new Ledger(':memory:'),current=claim('first-run-id');let paid=0;
 const raw=fakeSite({onControl:()=>({saved:true})});
 const original=raw.control.bind(raw);
 raw.control=async(name,body,options)=>{
  const result=await original(name,body,options);
  if(name==='ai-reserve')current.aiPolicy={...current.aiPolicy,aiEnabled:false};
  return result;
 };
 const engine=new AIEngine({site:raw,ledger,config,fetchImpl:async()=>{paid++;throw new Error('must not submit');}});
 await engine.run(current,{});assert.equal(paid,0);assert.equal(ledger.pending().length,0);
 assert.equal(raw.controls.at(-1).name,'ai-settle');ledger.close();
});

test('SIGTERM aborts an in-flight paid POST, preserves uncertainty and only performs bounded cleanup',async()=>{
 const ledger=new Ledger(':memory:');let entered;const started=new Promise(resolve=>entered=resolve);let posts=0,stopped=false;
 const afterStop=[];
 const site=new SiteClient(config,{fetchImpl:async(url,options)=>{
  const path=new URL(url).pathname;if(stopped)afterStop.push(path);
  if(path.endsWith('execution-plan'))return Response.json({recommendedBudgetSeconds:900,maxCalls:60});
  if(path.endsWith('resident-claim'))return Response.json(claim('first-run-id'));
  if(path.endsWith('resident-ai-reserve'))return Response.json({authorized:true,reservationId:JSON.parse(options.body).requestId});
  if(path.endsWith('cloud-pump'))return Response.json({productiveSteps:1});
  return Response.json({checkpointed:true});
 }});
 const worker=new ResidentWorker(config,{site,ledger,log:()=>{},fetchImpl:async(_url,options)=>{
  posts++;entered();return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));
 }});
 const running=worker.cycle();await started;const start=performance.now();stopped=true;worker.stop();await running;
 assert.ok(performance.now()-start<1000);assert.equal(posts,1);assert.equal(ledger.pending()[0].state,'uncertain');
 assert.ok(afterStop.every(p=>p.endsWith('resident-ai-settle')||p.endsWith('resident-complete')));
 assert.ok(afterStop.some(p=>p.endsWith('resident-complete')));ledger.close();
});

test('SIGTERM during a known response GET retains its ID and polling state',async()=>{
 const ledger=new Ledger(':memory:');ledger.save('old-request',{state:'polling',responseId:'resp_known',context:{input:[]}});
 let entered;const started=new Promise(resolve=>entered=resolve);
 const raw=fakeSite({onRequest:path=>path.endsWith('cloud-pump')?{productiveSteps:0}:{},onControl:name=>name==='claim'?claim('first-run-id'):{checkpointed:true}});
 const worker=new ResidentWorker(config,{site:raw,ledger,log:()=>{},fetchImpl:async(_url,options)=>{
  assert.equal(options.method,'GET');entered();return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));
 }});
 const running=worker.cycle();await started;worker.stop();await running;
 assert.equal(ledger.row('old-request').state,'polling');assert.equal(ledger.row('old-request').response_id,'resp_known');
 assert.equal(raw.controls.filter(c=>c.name==='ai-reserve').length,0);ledger.close();
});

test('response-body interruption and server errors after a Site write remain uncertain',async()=>{
 const bodyInterrupted=new SiteClient(config,{fetchImpl:async()=>({status:200,ok:true,text:async()=>{throw new Error('body interrupted');}})});
 await assert.rejects(bodyInterrupted.request('/api/research/report-request',{}),/SITE_WRITE_UNCERTAIN/);
 const failed=new SiteClient(config,{fetchImpl:async()=>new Response('',{status:503})});
 await assert.rejects(failed.request('/api/research/report-request',{}),/SITE_WRITE_UNCERTAIN/);
});

for(const mode of ['pending-post','long-poll-sleep'])test('actual SIGTERM exits promptly during '+mode+' and preserves request state',async()=>{
 const directory=mkdtempSync(path.join(tmpdir(),'resident-signal-'));
 const mainUrl=new URL('../main.mjs',import.meta.url).href,ledgerUrl=new URL('../ledger.mjs',import.meta.url).href;
 const code=`
  import {start} from ${JSON.stringify(mainUrl)};
  import {Ledger} from ${JSON.stringify(ledgerUrl)};
  const config=${JSON.stringify({...config,statePath:path.join(directory,'requests.sqlite'),healthHost:'127.0.0.1',healthPort:0,pollSeconds:60})};
  globalThis.fetch=async(url,options)=>{
   if(String(url).startsWith('https://api.openai.com/')){
    if(${JSON.stringify(mode)}==='long-poll-sleep'){
     if(options.method!=='POST')throw new Error('UNEXPECTED_PROVIDER_GET');
     setTimeout(()=>process.stdout.write('READY\\n'),100);
     return Response.json({id:'resp_known',status:'queued',output:[]});
    }
    process.stdout.write('READY\\n');
    return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));
   }
   const route=new URL(url).pathname;
   if(route.endsWith('execution-plan'))return Response.json({recommendedBudgetSeconds:900,maxCalls:60});
   if(route.endsWith('resident-claim'))return Response.json(${JSON.stringify(claim('child-run-id'))});
   if(route.endsWith('resident-ai-reserve'))return Response.json({authorized:true,reservationId:JSON.parse(options.body).requestId});
   if(route.endsWith('cloud-pump'))return Response.json({productiveSteps:1});
   return Response.json({checkpointed:true});
  };
  await start(config,['--once']);
  const ledger=new Ledger(config.statePath);
  process.stdout.write('RECOVERED:'+ledger.pending()[0]?.state+'\\n');ledger.close();
 `;
 const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','pipe','pipe']});
 let output='',errors='',sentAt=0;
 try{
  const result=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('SIGTERM_SHUTDOWN_TIMEOUT'));},5000);
   child.stdout.on('data',chunk=>{output+=chunk;if(!sentAt&&output.includes('READY\n')){sentAt=performance.now();child.kill('SIGTERM');}});
   child.stderr.on('data',chunk=>errors+=chunk);
   child.once('error',error=>{clearTimeout(timer);reject(error);});
   child.once('close',(code,signal)=>{clearTimeout(timer);resolve({code,signal});});
  });
  assert.ok(sentAt);assert.equal(result.code,0,errors);assert.equal(result.signal,null);
  assert.ok(performance.now()-sentAt<5000);assert.ok(output.includes('RECOVERED:'+(mode==='pending-post'?'uncertain':'polling')));
 }finally{child.kill('SIGKILL');rmSync(directory,{recursive:true,force:true});}
});

test('one claimed budget processes multiple productive rounds, reclaims before four minutes and stops when progress ends',async()=>{
 let now=0,pumps=0,claims=0;const ledger=new Ledger(':memory:');
 const raw=fakeSite({onRequest:path=>{
  if(path.endsWith('worker-instructions'))return {documents:{maxPerRun:12,pumpLimitField:'maxDocuments'}};
  if(path.endsWith('execution-plan'))return {recommendedBudgetSeconds:2700,maxCalls:180,counts:{ready:30}};
  if(path.endsWith('cloud-pump')){pumps++;now+=100000;return {productiveSteps:pumps<4?1:0};}
  return {};
 },onControl:name=>name==='claim'?{...claim('round-run-'+(++claims)),aiPolicy:{enabled:false}}:{checkpointed:true}});
 const worker=new ResidentWorker({...config,freeOnly:true},{site:raw,ledger,clock:()=>now,log:()=>{}});
 try{
  const result=await worker.cycle();assert.equal(result.status,'waiting');assert.equal(pumps,4);
  assert.equal(worker.state.rounds,4);assert.equal(worker.state.productiveRounds,3);
  assert.ok(claims>=2);assert.equal(worker.budget.startedAt,0);assert.equal(worker.budget.seconds,2700);
  assert.equal(worker.budget.calls,raw.requests.length+raw.controls.length);
  assert.equal(worker.state.aiStatus,'free-mode-ai-disabled');assert.equal(worker.state.waitReason,'no-verified-progress');
  assert.equal(worker.health().accessRefresh.automatic,false);
 }finally{ledger.close();}
});

test('an audit cursor scan cannot prolong a free cycle when all executable research is waiting',async()=>{
 const ledger=new Ledger(':memory:');let pumps=0,audits=0;
 const raw=fakeSite({onRequest:path=>{
  if(path.endsWith('worker-instructions'))return {documents:{maxPerRun:12,pumpLimitField:'maxDocuments'},audit:{step:'/api/research/audit-step'}};
  if(path.endsWith('execution-plan'))return {recommendedBudgetSeconds:2700,maxCalls:180,counts:{ready:30}};
  if(path.endsWith('cloud-pump')){pumps++;return {productiveSteps:0,waitingSteps:12,documentsProcessed:0};}
  if(path.endsWith('audit-step')){audits++;return {pass:2,scanned:100,enqueued:0,resolved:0,passComplete:false};}
  if(path.endsWith('audit'))return {cursor:{pass:2,scanned:100,complete:false}};
  return {};
 },onControl:name=>name==='claim'?{...claim('scan-only-run'),aiPolicy:{enabled:false}}:{checkpointed:true}});
 const worker=new ResidentWorker({...config,freeOnly:true},{site:raw,ledger,log:()=>{}});
 try{
  assert.equal((await worker.cycle()).status,'waiting');
  assert.equal(pumps,1);assert.equal(audits,1);
  assert.equal(worker.state.rounds,1);assert.equal(worker.state.productiveRounds,0);
  assert.deepEqual(worker.state.deterministic,[{stage:'audit',status:'observed',verified:true,productive:false}]);
  assert.equal(worker.state.waitReason,'no-verified-progress');
  assert.equal(raw.controls.at(-1).name,'complete');
  assert.ok(raw.requests.at(-1).path.endsWith('continuation'));
 }finally{ledger.close();}
});

test('reassessment can stop a productive round when the saved plan pauses, without resetting budget or continuing writes',async()=>{
 let now=0,pumps=0,plans=0;const ledger=new Ledger(':memory:');
 const raw=fakeSite({onRequest:path=>{
  if(path.endsWith('worker-instructions'))return {documents:{maxPerRun:12,pumpLimitField:'maxDocuments'}};
  if(path.endsWith('execution-plan'))return ++plans===1?{recommendedBudgetSeconds:2700,maxCalls:180,counts:{ready:30}}:{status:'paused',counts:{ready:0}};
  if(path.endsWith('cloud-pump')){pumps++;now+=160000;return {productiveSteps:1};}
  return {};
 },onControl:name=>name==='claim'?{...claim('paused-run-id'),aiPolicy:{enabled:false}}:{checkpointed:true}});
 const worker=new ResidentWorker({...config,freeOnly:true},{site:raw,ledger,clock:()=>now,log:()=>{}});
 try{
  const result=await worker.cycle();assert.equal(result.code,'WORKER_POLICY_CHANGED');assert.equal(pumps,2);
  assert.equal(plans,2);assert.equal(worker.budget.startedAt,0);assert.equal(worker.budget.maxCalls,180);
 }finally{ledger.close();}
});

test('pump rounds preserve the combined document allowance and pass zero after the run cap is consumed',async()=>{
 const ledger=new Ledger(':memory:');let pumps=0;const remaining=[];
 const raw=fakeSite({onRequest:(path,body)=>{
  if(path.endsWith('worker-instructions'))return {documents:{maxPerRun:12,pumpLimitField:'maxDocuments'}};
  if(path.endsWith('execution-plan'))return {recommendedBudgetSeconds:2700,maxCalls:180,counts:{ready:10}};
  if(path.endsWith('cloud-pump')){remaining.push(body.maxDocuments);return {productiveSteps:++pumps<3?1:0,documentsProcessed:pumps<=2?6:0};}
  return {};
 },onControl:name=>name==='claim'?{...claim('document-cap-run'),aiPolicy:{enabled:false}}:{checkpointed:true}});
 const worker=new ResidentWorker({...config,freeOnly:true},{site:raw,ledger,log:()=>{}});
 try{assert.equal((await worker.cycle()).status,'waiting');assert.deepEqual(remaining,[12,6,0]);assert.equal(worker.budget.documents,12);}
 finally{ledger.close();}
});

test('AI original fetches share the pump document cap and cannot reset it with a new tools instance',async()=>{
 const budget=new RuntimeBudget();budget.pumpDocumentLimitSupported=true;budget.recordPump({documentsProcessed:12});
 const {ResearchTools}=await import('../tools.mjs');let fetched=0;
 const site={origin:config.origin,queuedOriginals:new Map([['new-doc',{url:'https://issuer.example/annual'}]])};
 for(let i=0;i<2;i++){
  const tools=new ResearchTools(site,claim('doc-run'),{runtime:budget,originalFetch:async()=>{fetched++;return {status:'read',body:'readable original'};}});
  const result=await tools.call('fetch_original',{documentId:'new-doc',url:'https://issuer.example/annual'});
  assert.equal(result.error,'TOOL_DOCUMENT_LIMIT');
 }
 assert.equal(fetched,0);assert.equal(budget.documents,12);
});

test('a longer productive free loop never starts another AI run or resets its per-run turn allowance',async()=>{
 const ledger=new Ledger(':memory:');let pumps=0,posts=0;
 const raw=fakeSite({onRequest:path=>{
  if(path.endsWith('worker-instructions'))return {documents:{maxPerRun:12,pumpLimitField:'maxDocuments'}};
  if(path.endsWith('execution-plan'))return {recommendedBudgetSeconds:2700,maxCalls:180,counts:{ready:10}};
  if(path.endsWith('cloud-pump'))return {productiveSteps:++pumps<3?1:0,documentsProcessed:0};
  return {};
 },onControl:name=>name==='claim'?claim('one-ai-run'):{checkpointed:true}});
 const worker=new ResidentWorker(config,{site:raw,ledger,log:()=>{},fetchImpl:async()=>{posts++;return Response.json(response('resp_one_run'));}});
 try{assert.equal((await worker.cycle()).status,'waiting');assert.equal(pumps,3);assert.equal(posts,1);}
 finally{ledger.close();}
});

test('collection progress is independently read and a mismatched pulse stops further rounds',async()=>{
 const ledger=new Ledger(':memory:');let pumps=0;
 const raw=fakeSite({onRequest:path=>{
  if(path.endsWith('worker-instructions'))return {documents:{maxPerRun:12,pumpLimitField:'maxDocuments'}};
  if(path.endsWith('execution-plan'))return {recommendedBudgetSeconds:2700,maxCalls:180,counts:{ready:10}};
  if(path.endsWith('cloud-pump')){pumps++;return {checkedAt:'2026-10-29T00:00:00Z',productiveSteps:1,documentsProcessed:1};}
  if(path.endsWith('cloud-status'))return {pulse:{checkedAt:'a-different-request',productiveSteps:1}};
  return {};
 },onControl:name=>name==='claim'?{...claim('pulse-run'),aiPolicy:{enabled:false}}:{checkpointed:true}});
 const worker=new ResidentWorker({...config,freeOnly:true},{site:raw,ledger,log:()=>{}});
 try{const out=await worker.cycle();assert.equal(out.code,'DETERMINISTIC_READBACK_MISMATCH');assert.equal(pumps,1);assert.equal(worker.budget.documents,1);assert.equal(raw.controls.at(-1).name,'complete');}
 finally{ledger.close();}
});

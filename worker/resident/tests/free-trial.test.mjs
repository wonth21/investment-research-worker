import test from 'node:test';
import assert from 'node:assert/strict';
import {freeTrialConfig,FreeTrialSiteClient,UnpaidProgressLedger,startFreeTrial} from '../free-trial.mjs';
import {READ_PATHS,WRITE_PATHS} from '../config.mjs';
const env={SITE_URL:'https://site.test',SITE_SERVICE_BEARER:'private-site-value',
 SITE_ACCESS_OBTAINED_AT:new Date().toISOString(),
 OPENAI_API_KEY:'paid-key-must-never-be-used',WORKER_STATE_PATH:'/var/data/paid.sqlite',PORT:'10000'};
const allowedSteps=new Set(['/api/research/report-step','/api/research/audit-step','/api/research/event-step','/api/research/learning-prices','/api/research/quant-forward']);

test('free configuration permanently discards paid keys and durable paid state; progress storage cannot record a paid request',()=>{
 const config=freeTrialConfig(env);assert.equal(config.openaiKey,'');assert.equal(config.freeOnly,true);
 assert.equal(config.statePath,null);assert.equal(config.healthHost,'0.0.0.0');assert.equal(config.healthPort,10000);
 assert.ok(Object.isFrozen(config));assert.throws(()=>freeTrialConfig({...env,PORT:'bad'}),/TRIAL_PORT_INVALID/);
 const ledger=new UnpaidProgressLedger([env.SITE_SERVICE_BEARER]);
 assert.throws(()=>ledger.save('request',{state:'submitting'}),/TRIAL_PAID_LEDGER_DENIED/);
 assert.deepEqual(ledger.pending(),[]);ledger.meta('progress',{token:'blocked',text:env.SITE_SERVICE_BEARER});
 assert.ok(!JSON.stringify(ledger.getMeta('progress')).includes(env.SITE_SERVICE_BEARER));ledger.close();
});

test('free transport allows only fixed free steps and blocks paid controls and analyst writes',async()=>{
 const calls=[],config=freeTrialConfig(env);
 const site=new FreeTrialSiteClient(config,{queuedOriginals:new Map(),request(...args){calls.push(args);return {};},control(...args){calls.push(args);return {};}});
 for(const name of ['ai-reserve','ai-settle','config','../resident-ai-reserve'])assert.throws(()=>site.control(name,{}),/TRIAL_CONTROL_DENIED/);
 for(const path of WRITE_PATHS)if(path!=='/api/lab/cloud-pump'&&!allowedSteps.has(path))assert.throws(()=>site.request(path,{}),/TRIAL_WRITE_DENIED/);
 for(const step of allowedSteps){await site.request(step,{});assert.throws(()=>site.request(step,{includeAI:true}),/TRIAL_WRITE_DENIED/);}
 assert.throws(()=>site.request('/api/research/resident-ai-reserve'),/TRIAL_PATH_DENIED/);
 assert.throws(()=>site.request('https://other.test/api/lab/cloud-pump',{maxSteps:12}),/TRIAL_PATH_DENIED/);
 assert.throws(()=>site.request('/api/lab/cloud-pump',{maxSteps:13}),/TRIAL_WRITE_DENIED/);
 for(const maxDocuments of [-1,13,1.5,'1'])assert.throws(()=>site.request('/api/lab/cloud-pump',{maxSteps:12,maxDocuments}),/TRIAL_WRITE_DENIED/);
 assert.throws(()=>site.request('/api/lab/cloud-pump',{maxSteps:12,maxDocuments:0,includeAI:true}),/TRIAL_WRITE_DENIED/);
 await site.request('/api/lab/cloud-pump',{maxSteps:12});await site.control('claim',{});
 assert.equal(calls.length,7);
});

test('free pump accepts the validated remaining document allowance without permitting other mutable options',async()=>{
 const calls=[],site=new FreeTrialSiteClient(freeTrialConfig(env),{queuedOriginals:new Map(),request(...args){calls.push(args);}});
 await site.request('/api/lab/cloud-pump',{maxSteps:12,maxDocuments:0});
 await site.request('/api/lab/cloud-pump',{maxSteps:12,maxDocuments:12});
 assert.deepEqual(calls.map(c=>c[1].maxDocuments),[0,12]);
});

test('trusted access time never resets across cycles, restarts, backward clocks or cleanup and enforces both deadlines',()=>{
 const origin=Date.parse('2026-10-29T12:00:00.000Z');let now=origin;const clock=()=>now,calls=[];
 const config=freeTrialConfig({...env,SITE_ACCESS_OBTAINED_AT:new Date(origin).toISOString()},{clock});
 const raw={queuedOriginals:new Map(),request(...args){calls.push(args);},control(...args){calls.push(args);}};
 const site=new FreeTrialSiteClient(config,raw,{clock});
 now=origin+509999;site.control('claim',{});site.request('/api/lab/cloud-pump',{maxSteps:12});
 now=origin+510000;
 for(const call of [()=>site.control('claim',{}),()=>site.control('heartbeat',{}),()=>site.request('/api/lab/cloud-pump',{maxSteps:12}),()=>site.request('/api/lab/worker-instructions'),()=>site.request('/api/lab/worker-instructions',undefined,{final:true})])assert.throws(call,/SITE_ACCESS_REQUIRED/);
 const restarted=new FreeTrialSiteClient(config,raw,{clock});assert.throws(()=>restarted.control('claim',{}),/SITE_ACCESS_REQUIRED/);
 now=origin;assert.throws(()=>site.control('claim',{}),/SITE_ACCESS_REQUIRED/);
 now=origin+599999;site.control('complete',{runId:'existing'},{final:true});site.request('/api/research/continuation',undefined,{final:true});
 assert.equal(calls.length,4);assert.ok(calls.every(args=>args[2].signal instanceof AbortSignal));
 now=origin+600000;assert.throws(()=>site.control('complete',{}, {final:true}),/SITE_ACCESS_REQUIRED/);assert.throws(()=>site.request('/api/research/continuation',undefined,{final:true}),/SITE_ACCESS_REQUIRED/);assert.equal(calls.length,4);
 for(const value of [undefined,'invalid','2026-02-31T00:00:00.000Z',new Date(now+1).toISOString()])assert.throws(()=>freeTrialConfig({...env,SITE_ACCESS_OBTAINED_AT:value},{clock}),/TRIAL_ACCESS_TIME_REQUIRED/);
});

test('missing or invalid trusted timestamp leaves a configured free server dormant without treating startup as fresh access',async()=>{
 for(const timestamp of [undefined,'invalid',new Date(Date.now()+60000).toISOString()]){
  let factories=0;const runtime=await startFreeTrial({env:{...env,SITE_ACCESS_OBTAINED_AT:timestamp},port:0,clientFactory(){factories++;throw new Error('must not connect');}});
  try{await runtime.completion;const status=await(await fetch('http://127.0.0.1:'+runtime.address.port+'/health')).json();assert.equal(status.phase,'awaiting-connection');assert.equal(status.accessRefresh.automatic,false);assert.equal(factories,0);}finally{await runtime.stop();}
 }
});

test('actual free worker repeats bounded cycles while awake, verifies report storage, and health never starts a cycle',async()=>{
 const id='a'.repeat(64),calls=[],logs=[];let cycles=0,second;
 const twoCycles=new Promise(resolve=>{second=resolve;});
 const runtime=await startFreeTrial({env,port:0,sleep:()=>cycles>=2?new Promise(()=>{}):Promise.resolve(),
  log:record=>{logs.push(record);if(++cycles===2)second();},clientFactory:config=>({origin:config.origin,queuedOriginals:new Map(),
   async request(path,body){
    calls.push([path,body]);
    if(path==='/api/lab/worker-instructions')return {reports:{step:'/api/research/report-step'}};
    if(path==='/api/research/execution-plan')return {recommendedBudgetSeconds:900,maxCalls:60};
    if(path==='/api/lab/cloud-pump'){assert.deepEqual(body,{maxSteps:12});return {productiveSteps:1};}
    if(path==='/api/research/report-step')return {reportId:id,resultHash:'hash',created:true};
    if(path==='/api/research/report?id='+id)return {report:{id,resultHash:'hash',privateName:'hidden-company'}};
    if(path==='/api/research/continuation')return {metrics:{privateName:'hidden-company'}};
    throw new Error('UNEXPECTED_SITE_ROUTE');
   },
   async control(name,body){calls.push([name,body]);assert.ok(['claim','heartbeat','complete'].includes(name));
    return name==='claim'?{claimed:true,runId:'private-run',nextActions:[{kind:'reviews'}],
     aiPolicy:{enabled:true,aiEnabled:true},allowedActions:{read:[...READ_PATHS],write:[...WRITE_PATHS]}}:{verified:true};},
  })});
 try{
  await twoCycles;await new Promise(resolve=>setImmediate(resolve));const before=calls.length;
  const base='http://127.0.0.1:'+runtime.address.port;
  for(const path of ['/','/health','/health']){
   const response=await fetch(base+path),body=await response.text(),status=JSON.parse(body);
   assert.equal(response.status,200);assert.equal(status.paidAi,false);assert.equal(status.continuousWhileAwake,true);
   assert.equal(status.guaranteed24Hours,false);assert.equal(status.aiStatus,'disabled-in-free-mode');
   assert.ok(['waiting-for-next-cycle','working'].includes(status.phase));
   for(const secret of [env.SITE_URL,env.SITE_SERVICE_BEARER,env.OPENAI_API_KEY,'hidden-company','private-run'])assert.ok(!body.includes(secret));
  }
  assert.equal((await fetch(base+'/run',{method:'POST'})).status,404);assert.equal(calls.length,before);
  assert.equal(calls.filter(([path])=>path==='/api/lab/cloud-pump').length,2);
  assert.equal(calls.filter(([path])=>path==='/api/research/report?id='+id).length,2);
  assert.equal(calls.filter(([path])=>path==='complete').length,2);assert.ok(logs.every(row=>row.paidAi===false));
 }finally{await runtime.stop();}
 await runtime.completion;assert.equal(runtime.server.listening,false);
});

test('free status redacts failures and shutdown waits for the active worker before closing metadata',async()=>{
 let release,stops=0;const logs=[];
 const runtime=await startFreeTrial({env,port:0,log:row=>logs.push(row),clientFactory:()=>({queuedOriginals:new Map()}),
  workerFactory:(_config,{ledger})=>({
   health:()=>({status:'working'}),async run(){await new Promise(resolve=>{release=resolve;});assert.doesNotThrow(()=>ledger.pending());throw new Error(env.SITE_SERVICE_BEARER);},
   stop(){stops++;release?.();},
  })});
 await new Promise(resolve=>setImmediate(resolve));
 const body=await (await fetch('http://127.0.0.1:'+runtime.address.port+'/health')).text();
 assert.equal(JSON.parse(body).phase,'working');assert.ok(!body.includes(env.SITE_SERVICE_BEARER));
 await Promise.all([runtime.stop(),runtime.stop()]);assert.equal(stops,1);
 assert.ok(!JSON.stringify(logs).includes(env.SITE_SERVICE_BEARER));
});

test('missing connection stays dormant without client, worker or network activity',async()=>{
 let factories=0;
 const runtime=await startFreeTrial({env:{OPENAI_API_KEY:env.OPENAI_API_KEY},port:0,
  clientFactory(){factories++;throw new Error('must not create');},workerFactory(){factories++;throw new Error('must not create');}});
 try{await runtime.completion;const body=await (await fetch('http://127.0.0.1:'+runtime.address.port+'/health')).json();
  assert.equal(body.phase,'awaiting-connection');assert.equal(factories,0);
 }finally{await runtime.stop();}
});

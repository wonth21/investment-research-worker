import test from 'node:test';
import assert from 'node:assert/strict';
import {deterministicPass} from '../deterministic.mjs';
import {Ledger} from '../ledger.mjs';
import {READ_PATHS,WRITE_PATHS} from '../config.mjs';
import {localEnvironment,startLocal} from '../start-local.mjs';
import {EventEmitter} from 'node:events';
const id='a'.repeat(64),taskId='b'.repeat(64),queryId='c'.repeat(64);
const claim={allowedActions:{read:[...READ_PATHS],write:[...WRITE_PATHS]}};
const instructions={reports:{step:'/api/research/report-step'},audit:{step:'/api/research/audit-step'},
 learning:{pricesStep:'/api/research/learning-prices'},events:{step:'/api/research/event-step'}};

test('deterministic pass saves actual report, price task, audit cursor and event search readbacks without AI',async()=>{
 const ledger=new Ledger(':memory:'),calls=[];
 const responses={
  '/api/research/report-step':{reportId:id,resultHash:'hash',created:true,status:'provisional'},
  ['/api/research/report?id='+id]:{report:{id,resultHash:'hash'}},
  '/api/research/learning-prices':{taskId,status:'complete',newBars:2,storedBars:2},
  ['/api/research/learning-prices?id='+taskId]:{task:{id:taskId,status:'complete',storedBars:2}},
  '/api/research/audit-step':{pass:3,passComplete:false,scanned:20,enqueued:1,changes:[{id,kind:'enqueued',queryIds:[queryId]}]},
  ['/api/research/audit?ids='+id]:{cursor:{pass:3,complete:false,scanned:140},items:[{id,attempts:[{queryId,outcome:'queued'}]}]},
  '/api/research/event-step':{queryId,status:'queued'},
  ['/api/research/search-status?ids='+queryId]:{queries:[{id:queryId,status:'queued'}]},
 };
 const site={async request(path,body){calls.push([path,body]);assert.ok(path in responses,path);return responses[path];}};
 try{
  const result=await deterministicPass({site,claim,instructions,ledger});
  assert.equal(result.writes,4);assert.ok(result.observations.every(row=>row.verified));
  assert.deepEqual(calls.filter(([,body])=>body!==undefined).map(([path])=>path),
   ['/api/research/report-step','/api/research/learning-prices','/api/research/audit-step','/api/research/event-step']);
  assert.equal(ledger.getMeta('deterministic:report').readback.report.id,id);
  assert.equal(ledger.getMeta('deterministic:learning-prices').readback.task.storedBars,2);
 }finally{ledger.close();}
});

test('old server capabilities and missing readback permissions never trigger an unsupported deterministic write',async()=>{
 const ledger=new Ledger(':memory:');let requests=0;
 const site={async request(){requests++;throw new Error('must not send');}};
 try{
  assert.equal((await deterministicPass({site,claim,instructions:{},ledger})).writes,0);
  assert.equal((await deterministicPass({site,claim:{allowedActions:{write:[...WRITE_PATHS],read:[]}},instructions,ledger})).writes,0);
  assert.equal((await deterministicPass({site,claim:{allowedActions:{write:[...WRITE_PATHS],read:['/api/research/reports']}},instructions:{reports:instructions.reports},ledger})).writes,0);
  assert.equal(requests,0);
 }finally{ledger.close();}
});

test('a due-only audit without a pass identifier is an aggregate observation rather than a false saved-cursor claim',async()=>{
 const ledger=new Ledger(':memory:');
 try{
  const result=await deterministicPass({site:{async request(_path,body){return body?{scanned:0,enqueued:1,passComplete:true}:{cursor:{pass:3,scanned:100,complete:true}};}},
   claim,instructions:{audit:instructions.audit},ledger});
  assert.equal(result.writes,0);assert.equal(result.observations[0].verified,false);
 }finally{ledger.close();}
});

test('audit cursor scans are verified bookkeeping and only new follow-up or resolution work is productive',async()=>{
 const ledger=new Ledger(':memory:');
 try{
  const proof={kind:'stored-document-excerpt',evidenceIds:[taskId]},item={id,state:'resolved',resolutionEvidence:proof,attempts:[{queryId,outcome:'queued'}]};
  for(const [changes,productive] of [[[],false],[[{id,kind:'enqueued',queryIds:[queryId]}],true],[[{id,kind:'resolved',resolutionEvidence:proof}],true]]){
   const result=await deterministicPass({site:{async request(path,body){if(body)return {pass:3,scanned:100,passComplete:false,changes};assert.equal(path,'/api/research/audit'+(changes.length?'?ids='+id:''));return {cursor:{pass:3,scanned:200,complete:false},items:[item]};}},claim,instructions:{audit:instructions.audit},ledger});
   assert.equal(result.observations[0].verified,true);
   assert.equal(result.observations[0].productive,productive);
   assert.equal(result.writes,Number(productive));
   assert.equal(ledger.getMeta('deterministic:audit').readback.cursor.scanned,200);
  }
 }finally{ledger.close();}
});

test('audit useful progress requires exact owned changed items, not aggregate counts or arbitrary paths',async()=>{
 const ledger=new Ledger(':memory:'),change={id,kind:'enqueued',queryIds:[queryId]};
 try{
  for(const changes of [[change],[{...change,id:'../../other'}]]){
   let reads=0;
   await assert.rejects(deterministicPass({site:{async request(_path,body){if(body)return {pass:3,scanned:1,passComplete:false,changes};reads++;return {cursor:{pass:3,scanned:1,complete:false},items:[],counts:{resolved:100}};}},claim,instructions:{audit:instructions.audit},ledger}),/DETERMINISTIC_READBACK_MISMATCH/);
   assert.equal(reads,changes[0].id===id?1:0);
  }
  const proof={kind:'stored-document-excerpt',evidenceIds:[taskId]},result=await deterministicPass({site:{async request(_path,body){return body?{scanned:0,resolved:1,changes:[{id,kind:'resolved',resolutionEvidence:proof}]}:{items:[{id,state:'resolved',resolutionEvidence:proof}]};}},claim,instructions:{audit:instructions.audit},ledger});
  assert.equal(result.writes,1);assert.equal(result.observations[0].verified,true);
  await assert.rejects(deterministicPass({site:{async request(_path,body){return body?{scanned:0,resolved:1,changes:[{id,kind:'resolved',resolutionEvidence:proof}]}:{items:[{id,state:'resolved',resolutionEvidence:{...proof,evidenceIds:[queryId]}}]};}},claim,instructions:{audit:instructions.audit},ledger}),/DETERMINISTIC_READBACK_MISMATCH/);
 }finally{ledger.close();}
});

test('mismatched persisted report is rejected and unchanged or aggregate-only results are not progress',async()=>{
 const ledger=new Ledger(':memory:');
 const only={reports:instructions.reports};let mismatch=true;
 const site={async request(path,body){return body?{reportId:id,resultHash:'saved',created:false}:path.includes('?')?{report:{id,resultHash:mismatch?'different':'saved'}}:{};}};
 try{
  await assert.rejects(deterministicPass({site,claim,instructions:only,ledger}),/DETERMINISTIC_READBACK_MISMATCH/);
  mismatch=false;const result=await deterministicPass({site,claim,instructions:only,ledger});
  assert.equal(result.writes,0);assert.equal(result.observations[0].verified,true);
  const aggregate=await deterministicPass({site:{async request(path,body){return body?{checked:10,candidates:1}:{events:[],candidates:[]};}},claim,instructions:{events:instructions.events},ledger});
  assert.equal(aggregate.writes,0);assert.equal(aggregate.observations[0].verified,false);
 }finally{ledger.close();}
});

test('an uncertain deterministic write reads saved state once and yields without repeating its POST',async()=>{
 const ledger=new Ledger(':memory:'),calls=[];
 try{
  await assert.rejects(deterministicPass({site:{async request(path,body,options){
   calls.push({path,body,options});if(body)throw new Error('SITE_WRITE_UNCERTAIN');return {reports:[{id}]};
  }},claim,instructions:{reports:instructions.reports},ledger}),/SITE_WRITE_UNCERTAIN/);
  assert.equal(calls.length,2);assert.equal(calls.filter(call=>call.body).length,1);
  assert.equal(calls[1].options.final,true);assert.equal(calls[1].options.timeoutMs,10000);
  assert.equal(ledger.getMeta('deterministic:report').status,'write-uncertain');
  assert.equal(ledger.getMeta('deterministic:report').productive,false);
 }finally{ledger.close();}
});

test('local launcher prompts secrets through hidden input and uses a durable ledger without creating credential files',async()=>{
 const questions=[];const values=['https://site.test','private-site-token',''];
 const env=await localEnvironment({env:{PATH:'safe-path'},root:'/local/project',ask:async(...args)=>{questions.push(args);return values.shift();}});
 assert.equal(env.SITE_SERVICE_BEARER,'private-site-token');assert.equal(env.OPENAI_API_KEY,'');
 assert.equal(env.WORKER_STATE_PATH,'/local/project/resident-data/resident.sqlite');
 assert.equal(env.WORKER_HEALTH_HOST,'127.0.0.1');
 assert.equal(questions[1][1].hidden,true);assert.equal(questions[2][1].hidden,true);
 assert.ok(!JSON.stringify(questions).includes('private-site-token'));
});

test('local launcher sends credentials only through process environment and clears its temporary copy',async()=>{
 let options,argumentsSeen,environmentAtSpawn;const output=[];
 const child=new EventEmitter();child.killed=false;
 const running=startLocal({env:{SITE_URL:'https://site.test',SITE_SERVICE_BEARER:'site-secret',OPENAI_API_KEY:'ai-secret'},
  args:['--once'],ask:()=>{throw new Error('must not ask');},output:{write:x=>output.push(x)},
  spawnImpl(_command,args,opts){argumentsSeen=args;options=opts;environmentAtSpawn={...opts.env};queueMicrotask(()=>child.emit('exit',0));return child;}});
 assert.equal(await running,0);assert.ok(!JSON.stringify(argumentsSeen).includes('secret'));
 assert.equal(environmentAtSpawn.SITE_SERVICE_BEARER,'site-secret');assert.equal(environmentAtSpawn.OPENAI_API_KEY,'ai-secret');
 assert.equal(options.shell,false);assert.equal(options.env.SITE_SERVICE_BEARER,undefined);assert.equal(options.env.OPENAI_API_KEY,undefined);
 assert.ok(!output.join('').includes('site-secret'));assert.ok(!output.join('').includes('ai-secret'));
});

test('forward numeric forecasts and realized comparisons require exact persisted readback, and duplicate reads are not progress',async()=>{
 const ledger=new Ledger(':memory:'),forecastId='d'.repeat(64),comparisonId='e'.repeat(64),predictionHash='f'.repeat(64);
 const offered={quantForward:{step:'/api/research/quant-forward'}};
 let stage='frozen',created=true,bad=false;
 const site={async request(path,body){if(body)return {forecastId,comparisonId,comparisonHash:predictionHash,status:stage,created,productive:created,newForecasts:stage==='frozen'?1:0,evaluated:stage==='compared'?1:0};assert.equal(path,'/api/research/quant-forward?id='+forecastId);return {forecast:{id:forecastId,snapshot:{predictionHash}},comparison:stage==='compared'?{id:bad?'wrong':comparisonId,comparisonHash:predictionHash,predictionHash,result:{returnError:.1}}:null};}};
 try{
  assert.equal((await deterministicPass({site,claim,instructions:offered,ledger})).writes,1);
  stage='compared';assert.equal((await deterministicPass({site,claim,instructions:offered,ledger})).writes,1);
  created=false;assert.equal((await deterministicPass({site,claim,instructions:offered,ledger})).writes,0);
  bad=true;await assert.rejects(deterministicPass({site,claim,instructions:offered,ledger}),/DETERMINISTIC_READBACK_MISMATCH/);
 }finally{ledger.close();}
});

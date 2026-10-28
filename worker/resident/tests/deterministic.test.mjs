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
  '/api/research/audit-step':{pass:3,passComplete:false,scanned:20,enqueued:1},
  '/api/research/audit':{cursor:{pass:3,complete:false,scanned:140}},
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

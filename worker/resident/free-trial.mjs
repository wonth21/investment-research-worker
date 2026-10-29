#!/usr/bin/env node
import http from 'node:http';
import {pathToFileURL} from 'node:url';
import {configFromEnv} from './config.mjs';
import {safePersist} from './ledger.mjs';
import {SiteClient} from './site-client.mjs';
import {ResidentWorker} from './main.mjs';

const STEPS=new Set(['/api/research/report-step','/api/research/audit-step',
 '/api/research/event-step','/api/research/learning-prices','/api/research/quant-forward']);
function trialPort(env){const port=Number(env.PORT||10000);if(!Number.isInteger(port)||port<1||port>65535)throw new Error('TRIAL_PORT_INVALID');return port;}
function accessTime(env,now){const value=env.SITE_ACCESS_OBTAINED_AT;if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))return null;const time=Date.parse(value);return Number.isFinite(time)&&new Date(time).toISOString()===value&&time<=now?time:null;}

/** Ephemeral free service: paid requests are impossible, even with a key in env. */
export function freeTrialConfig(env=process.env,{clock=Date.now}={}){
 const accessObtainedAt=accessTime(env,clock());if(accessObtainedAt===null)throw new Error('TRIAL_ACCESS_TIME_REQUIRED');
 const config=configFromEnv({SITE_URL:env.SITE_URL,SITE_SERVICE_BEARER:env.SITE_SERVICE_BEARER,OPENAI_API_KEY:'',WORKER_IDLE_SECONDS:env.WORKER_IDLE_SECONDS});
 return Object.freeze({...config,accessObtainedAt,openaiKey:'',freeOnly:true,statePath:null,healthHost:'0.0.0.0',healthPort:trialPort(env)});
}

/** Progress metadata only. This is deliberately not a paid-request ledger. */
export class UnpaidProgressLedger{
 constructor(secrets=[]){this.values=new Map();this.secrets=secrets;}
 pending(){return [];}
 recover(){return [];}
 row(){return null;}
 save(){throw new Error('TRIAL_PAID_LEDGER_DENIED');}
 meta(key,value){this.values.set(key,safePersist(value,this.secrets));}
 getMeta(key){return this.values.get(key)??null;}
 close(){this.values.clear();this.secrets=[];}
}

/** Defense in depth: no analyst writes, paid reservations or arbitrary bodies. */
export class FreeTrialSiteClient{
 constructor(config,client=new SiteClient(config),{clock=Date.now}={}){this.client=client;this.origin=config.origin;this.queuedOriginals=client.queuedOriginals;this.clock=clock;this.latestTime=clock();Object.defineProperty(this,'accessObtainedAt',{value:config.accessObtainedAt});if(!Number.isFinite(this.accessObtainedAt)||this.accessObtainedAt>this.latestTime)throw new Error('TRIAL_ACCESS_TIME_REQUIRED');}
 accessAge(){this.latestTime=Math.max(this.latestTime,this.clock());return this.latestTime-this.accessObtainedAt;}
 accessOptions(options={},cleanup=false){const age=this.accessAge();if(age>=600000||age>=510000&&!cleanup)throw new Error('SITE_ACCESS_REQUIRED');const timeout=Math.max(1,Math.floor(Math.min(cleanup?10000:30000,600000-age)));const signal=AbortSignal.timeout(timeout);return {...options,signal:options.signal?AbortSignal.any([options.signal,signal]):signal};}
 request(path,body,options){
  let url;try{url=new URL(path,this.origin);}catch{throw new Error('TRIAL_PATH_DENIED');}
  if(url.origin!==this.origin||!path.startsWith('/api/')||url.hash||/resident-ai-(reserve|settle)/.test(url.pathname))throw new Error('TRIAL_PATH_DENIED');
  if(body!==undefined){
   const empty=body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===0;
   const pump=path==='/api/lab/cloud-pump'&&body&&typeof body==='object'&&!Array.isArray(body)&&
    Object.keys(body).every(k=>['maxSteps','maxDocuments'].includes(k))&&body.maxSteps===12&&
    (body.maxDocuments===undefined||Number.isInteger(body.maxDocuments)&&body.maxDocuments>=0&&body.maxDocuments<=12);
   if(!pump&&!(STEPS.has(path)&&empty))throw new Error('TRIAL_WRITE_DENIED');
  }
  const cleanup=body===undefined&&options?.final===true&&['/api/research/continuation','/api/lab/cloud-status','/api/research/report','/api/research/quant-forward','/api/research/learning-prices','/api/research/audit','/api/research/search-status'].includes(url.pathname);
  return this.client.request(path,body,this.accessOptions(options,cleanup));
 }
 control(name,body,options){if(!['claim','heartbeat','complete'].includes(name))throw new Error('TRIAL_CONTROL_DENIED');return this.client.control(name,body,this.accessOptions(options,name==='complete'&&options?.final===true));}
}

function publicPhase(worker,stopping,failed){
 if(stopping)return 'stopping';if(failed)return 'needs-review';
 const status=worker?.health?.().status;
 return ({working:'working',paused:'paused','access-required':'connection-required',
  'retry-wait':'retry-wait',waiting:'waiting-for-work',ready:'waiting-for-next-cycle',stopped:'stopped'})[status]||'starting';
}

/** Repeat bounded claimed cycles while Render keeps this process awake.
 * No requests to its own public URL and no idle/sleep avoidance mechanism.
 */
export async function startFreeTrial({env=process.env,port,clock=Date.now,clientFactory=config=>new SiteClient(config),
 workerFactory=(config,options)=>new ResidentWorker(config,options),sleep,
 log=record=>process.stdout.write(JSON.stringify(record)+'\n')}={}){
 const awaitingConnection=!env.SITE_URL||!env.SITE_SERVICE_BEARER||accessTime(env,clock())===null;
 const config=awaitingConnection?{healthHost:'0.0.0.0',healthPort:trialPort(env)}:freeTrialConfig(env,{clock});
 const ledger=awaitingConnection?null:new UnpaidProgressLedger([config.siteToken,env.OPENAI_API_KEY]);
 const site=awaitingConnection?null:new FreeTrialSiteClient(config,clientFactory(config),{clock});
 const worker=awaitingConnection?null:workerFactory(config,{site,ledger,sleep,log:record=>{
  // No Site IDs, credentials, provider details, or private research in public logs.
  if(record.event==='cycle_verified')log({event:'free_cycle_verified',paidAi:false,goalCompleted:false});
 }});
 let stopping=false,failed=false,closed=false,stopPromise;
 const server=http.createServer((req,res)=>{
  if(req.method!=='GET'||!['/','/health'].includes(req.url)){res.writeHead(404,{'cache-control':'no-store'}).end();return;}
  res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});
  res.end(JSON.stringify({ok:true,mode:'free-continuous',
   phase:awaitingConnection?'awaiting-connection':site.accessAge()>=510000?'connection-required':publicPhase(worker,stopping,failed),
   accessRefresh:{automatic:false,trustedLauncherRequired:true,newWorkSeconds:510,accessSeconds:600},
   paidAi:false,aiStatus:'disabled-in-free-mode',
   hosting:'render-free-may-sleep',continuousWhileAwake:true,guaranteed24Hours:false,
   verification:'Process status only; verify saved results in the private Site.'}));
 });
 try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port??config.healthPort,config.healthHost,resolve);});}
 catch{ledger?.close();throw new Error('TRIAL_LISTEN_FAILED');}
 const completion=Promise.resolve().then(async()=>{
  if(awaitingConnection||stopping)return;
  try{await worker.run();}catch{failed=true;log({event:'free_worker_stopped_needs_review',paidAi:false,goalCompleted:false});}
 });
 const stop=()=>{
  if(stopPromise)return stopPromise;stopping=true;worker?.stop();
  stopPromise=completion.finally(()=>{
   if(!closed){closed=true;ledger?.close();}server.closeAllConnections();
   return new Promise(resolve=>server.close(resolve));
  }).finally(()=>{process.off('SIGTERM',onSignal);process.off('SIGINT',onSignal);});
  return stopPromise;
 };
 const onSignal=()=>{void stop();};process.once('SIGTERM',onSignal);process.once('SIGINT',onSignal);
 return {server,address:server.address(),completion,stop};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)startFreeTrial().catch(()=>{
 process.stderr.write(JSON.stringify({event:'free_worker_startup_failed',credentialsPrinted:false})+'\n');process.exitCode=1;
});

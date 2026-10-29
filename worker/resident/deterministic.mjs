import {isDeepStrictEqual} from 'node:util';
const HEX=/^[a-f0-9]{64}$/;
const STAGES=[
 {name:'quant-forward',path:'/api/research/quant-forward',read:'/api/research/quant-forward',advertised:i=>i?.quantForward?.step},
 {name:'report',path:'/api/research/report-step',read:'/api/research/reports',extraRead:'/api/research/report',advertised:i=>i?.reports?.step},
 {name:'learning-prices',path:'/api/research/learning-prices',read:'/api/research/learning-prices',advertised:i=>i?.learning?.pricesStep},
 {name:'audit',path:'/api/research/audit-step',read:'/api/research/audit',advertised:i=>i?.audit?.step},
 {name:'events',path:'/api/research/event-step',read:'/api/research/events',advertised:i=>i?.events?.step},
];

/** Only server-owned deterministic steps. No original-source interpretation or AI. */
export async function deterministicPass({site,claim,instructions,ledger,reportsOnly=false}){
 const observations=[];
 for(const stage of STAGES){
  if(reportsOnly&&stage.name!=='report')continue;
  // Old servers may list a route without implementing its POST. Require the
  // latest instructions to advertise it and the current lease to delegate it.
  if(stage.advertised(instructions)!==stage.path||
     !claim.allowedActions?.write?.includes(stage.path)||
     !claim.allowedActions?.read?.includes(stage.read)||
     stage.extraRead&&!claim.allowedActions.read.includes(stage.extraRead))continue;
  let result;
  try{result=await site.request(stage.path,{});}
  catch(error){
   if(error?.message==='SITE_WRITE_UNCERTAIN'){
    // An interrupted write may already have committed. Observe stored state
    // once, then yield; never repeat the POST to find out what happened.
    let readback=null;
    try{readback=await site.request(stage.read,undefined,{maintenance:true,final:true,timeoutMs:10000});}catch{}
    ledger.meta('deterministic:'+stage.name,{stage:stage.name,at:new Date().toISOString(),
     status:'write-uncertain',verified:false,productive:false,readback});
   }
   throw error;
  }
  let readback,verified=false,productive=false;
  if(stage.name==='quant-forward'&&HEX.test(result?.forecastId||'')){
   readback=await site.request(stage.read+'?id='+result.forecastId);
   const forecast=readback?.forecast,comparison=readback?.comparison;
   verified=forecast?.id===result.forecastId&&HEX.test(forecast?.snapshot?.predictionHash||'')&&
    (!result.predictionHash||forecast.snapshot.predictionHash===result.predictionHash)&&
    (result.status!=='compared'||comparison?.id===result.comparisonId&&
     HEX.test(result.comparisonHash||'')&&comparison.comparisonHash===result.comparisonHash&&comparison.predictionHash===forecast.snapshot.predictionHash&&!!comparison?.result);
   if(!verified)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   productive=verified&&result.created===true&&result.productive===true&&
    (result.status==='frozen'&&result.newForecasts===1||result.status==='compared'&&result.evaluated===1);
  }else if(stage.name==='report'&&HEX.test(result?.reportId||'')){
   readback=await site.request('/api/research/report?id='+result.reportId);
   verified=readback?.report?.id===result.reportId&&(!result.resultHash||readback.report.resultHash===result.resultHash);
   if(!verified)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   // Re-reading an unchanged report is verification, not new analysis progress.
   productive=verified&&result.created===true;
  }else if(stage.name==='audit'){
   const changes=Array.isArray(result?.changes)?result.changes:[];
   const validChanges=changes.length<=100&&changes.every(c=>HEX.test(c?.id||'')&&
    (c.kind==='resolved'&&c.resolutionEvidence&&typeof c.resolutionEvidence==='object'||
     c.kind==='enqueued'&&Array.isArray(c.queryIds)&&c.queryIds.length>0&&c.queryIds.length<=12&&c.queryIds.every(id=>HEX.test(id))));
   if(!validChanges)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   readback=await site.request(stage.read+(changes.length?'?ids='+encodeURIComponent([...new Set(changes.map(c=>c.id))].join(',')):''));
   const exactCursor=Number.isInteger(result?.pass);
   const cursorVerified=exactCursor&&readback?.cursor?.pass===result.pass&&
    Number(readback.cursor.scanned)>=Number(result.scanned)&&readback.cursor.complete===result.passComplete;
   const changedItems=new Map((readback?.items||[]).map(item=>[item.id,item]));
   const changesVerified=changes.length>0&&changes.every(c=>{const item=changedItems.get(c.id);return c.kind==='resolved'?
    item?.state==='resolved'&&isDeepStrictEqual(item.resolutionEvidence,c.resolutionEvidence):
    c.queryIds.every(id=>item?.attempts?.some(a=>a.queryId===id));});
   verified=exactCursor?cursorVerified&&(!changes.length||changesVerified):changesVerified;
   if((exactCursor||changes.length)&&!verified)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   // Advancing the audit cursor verifies bookkeeping. It must not keep a free
   // worker busy when collection and analysis are waiting. Only newly queued
   // follow-up work or newly resolved gaps are useful audit progress.
   productive=verified&&changesVerified;
  }else if(stage.name==='learning-prices'){
   readback=await site.request(stage.read+(HEX.test(result?.taskId||'')?'?id='+result.taskId:''));
   verified=!!result?.taskId&&readback?.task?.id===result.taskId&&
    readback.task.status===result.status&&Number(readback.task.storedBars)>=Number(result.storedBars||0);
   if(result?.taskId&&!verified)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   productive=verified&&result.newBars>0;
  }else if(stage.name==='events'&&HEX.test(result?.queryId||'')&&claim.allowedActions.read.includes('/api/research/search-status')){
   readback=await site.request('/api/research/search-status?ids='+result.queryId);
   verified=readback?.queries?.some(q=>q.id===result.queryId)===true;
   if(!verified)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   productive=verified&&result.status==='queued';
  }else{
   // Some old server versions expose only aggregate reads. Preserve that
   // observation, but never call it proof that a particular task was saved.
   readback=await site.request(stage.read);
  }
  const observation={stage:stage.name,at:new Date().toISOString(),
   status:result?.status||(!result?'waiting':'observed'),verified,productive,
   reportId:result?.reportId||null,taskId:result?.taskId||null,forecastId:result?.forecastId||null};
  ledger.meta('deterministic:'+stage.name,{...observation,result,readback});
  observations.push(observation);
 }
 return {observations,writes:observations.filter(o=>o.productive).length};
}

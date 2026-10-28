const HEX=/^[a-f0-9]{64}$/;
const STAGES=[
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
  if(stage.name==='report'&&HEX.test(result?.reportId||'')){
   readback=await site.request('/api/research/report?id='+result.reportId);
   verified=readback?.report?.id===result.reportId&&(!result.resultHash||readback.report.resultHash===result.resultHash);
   if(!verified)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   // Re-reading an unchanged report is verification, not new analysis progress.
   productive=verified&&result.created===true;
  }else if(stage.name==='audit'){
   readback=await site.request(stage.read);
   const exactCursor=Number.isInteger(result?.pass);
   verified=exactCursor&&readback?.cursor?.pass===result.pass&&
    Number(readback.cursor.scanned)>=Number(result.scanned)&&readback.cursor.complete===result.passComplete;
   if(exactCursor&&!verified)throw new Error('DETERMINISTIC_READBACK_MISMATCH');
   productive=verified&&(result.scanned>0||result.enqueued>0);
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
   reportId:result?.reportId||null,taskId:result?.taskId||null};
  ledger.meta('deterministic:'+stage.name,{...observation,result,readback});
  observations.push(observation);
 }
 return {observations,writes:observations.filter(o=>o.productive).length};
}

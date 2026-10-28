const RESPONSE_ID=/^resp_[a-zA-Z0-9_-]{1,180}$/;
/** Local status deliberately excludes prompts, source text, keys and request bodies. */
export function localRequestStatus(ledger){return {requests:ledger.pending().map(r=>({requestId:r.id,state:r.state,responseId:r.response_id||null,updatedAt:r.updated_at,code:typeof r.context?.reason==='string'&&/^[A-Z][A-Z0-9_]{0,80}$/.test(r.context.reason)?r.context.reason:null})),verification:'Local request journal only; not proof of provider or Site completion.'};}
/** An operator supplies a known response ID; it is retrieved, never recreated. */
export async function resolveStoredRequest(ledger,id,responseId,{loadResponse}){
 const record=typeof id==='string'?ledger.row(id):null;if(!record||!['uncertain','reserved','submitting','polling','complete'].includes(record.state))throw new Error('RECONCILE_REQUEST_NOT_PENDING');if(record.context?.tool||record.state==='applying')throw new Error('MANUAL_SITE_READBACK_REQUIRED');if(!RESPONSE_ID.test(responseId||''))throw new Error('RECONCILE_RESPONSE_ID_INVALID');if(record.response_id&&record.response_id!==responseId)throw new Error('RECONCILE_RESPONSE_ID_MISMATCH');
 const response=await loadResponse(responseId);if(response?.id!==responseId||response?.metadata?.resident_request_id!==id)throw new Error('RECONCILE_METADATA_MISMATCH');
 if(!['queued','in_progress','completed','failed','cancelled','incomplete'].includes(response.status))throw new Error('RECONCILE_RESPONSE_STATUS_INVALID');
 // Restore polling only. The normal worker reconciles usage with the Site and
 // independently checks any proposed write. This command never executes tools.
 ledger.save(id,{state:'polling',responseId,context:{...record.context,manuallyReconciledAt:new Date().toISOString()}});return {requestId:id,state:'polling',responseId,providerStatus:response.status,resubmitted:false,toolsExecuted:false};
}

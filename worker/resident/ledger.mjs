import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
const forbidden=/token|secret|password|authorization|credential|api.?key|owner.?key/i;
export function safePersist(v,secrets=[]){if(Array.isArray(v))return v.map(x=>safePersist(x,secrets));if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).filter(([k])=>!forbidden.test(k)).map(([k,x])=>[k,safePersist(x,secrets)]));if(typeof v==='string')return secrets.filter(Boolean).reduce((s,x)=>s.split(x).join('[REDACTED]'),v);return v;}
export class Ledger{
 constructor(file,{secrets=[]}={}){if(file!==':memory:')mkdirSync(dirname(file),{recursive:true,mode:0o700});this.db=new DatabaseSync(file);this.secrets=secrets;this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,run_id TEXT,state TEXT NOT NULL,response_id TEXT,reservation_id TEXT,context TEXT NOT NULL,updated_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);');}
 row(id){const r=this.db.prepare('SELECT * FROM requests WHERE id=?').get(id);return r?{...r,context:JSON.parse(r.context)}:null;}
 save(id,{runId,state,responseId=null,reservationId=null,context={}}){const old=this.row(id);this.db.prepare('INSERT INTO requests VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,response_id=excluded.response_id,reservation_id=excluded.reservation_id,context=excluded.context,updated_at=excluded.updated_at').run(id,runId||old?.run_id||'',state,responseId??old?.response_id??null,reservationId??old?.reservation_id??null,JSON.stringify(safePersist(context,this.secrets)),new Date().toISOString());return this.row(id);}
 pending(){return this.db.prepare("SELECT id FROM requests WHERE state IN ('reserved','submitting','polling','uncertain','applying','complete') ORDER BY updated_at").all().map(x=>this.row(x.id));}
 recover(){this.db.prepare("UPDATE requests SET state='uncertain' WHERE state IN ('reserved','submitting','applying')").run();return this.pending();}
 getMeta(key){const r=this.db.prepare('SELECT value FROM meta WHERE key=?').get(key);return r?JSON.parse(r.value):null;}
 meta(key,value){this.db.prepare('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(safePersist(value,this.secrets)));}
 close(){this.db.close();}
}

// Single synthetic exchange. No scheduler, retry, native reservation or release.
import {request} from 'node:https';
import type {Database} from 'better-sqlite3';
import {z} from 'zod';
import {labOffer,labResult} from './localHttp.js';

type Offer=z.infer<typeof labOffer>;
type Config=Pick<Offer,'owner'|'device'|'boot'|'task'> & {
  port:number; ca:Buffer; cert:Buffer; key:Buffer; secret:string;
  reserve:(offer:Readonly<Offer>)=>'busy'|string;
  infer:(text:string)=>unknown;
};

export function initLabWorker(db:Database){
  db.exec(`CREATE TABLE lab_attempts(job TEXT PRIMARY KEY, nonce TEXT UNIQUE NOT NULL,
    reservation TEXT UNIQUE NOT NULL, started INTEGER NOT NULL DEFAULT 0) STRICT`);
}

export async function pollOnce(db:Database,c:Config){
  const {owner,device,boot,task,port,ca,cert,key,secret}=c;
  if(db.inTransaction || !Number.isInteger(port)||port<1||port>65535) return 'refused';
  const until=performance.now()+5000;
  let deadline=Date.now()+5000;
  const left=()=>Math.floor(Math.min(deadline-Date.now(),until-performance.now()));
  const post=(phase:'poll'|'decide'|'result',data:unknown)=>new Promise<{status:number;body:string}>((resolve,reject)=>{
    const body=JSON.stringify(data);
    const ms=left();
    if(ms<1 || Buffer.byteLength(body)>8192) throw Error('Limit');
    const req=request({host:'127.0.0.1',port,path:'/lab/classifier/'+phase,method:'POST',
      agent:false,ca,cert,key,rejectUnauthorized:true,signal:AbortSignal.timeout(ms),
      headers:{authorization:'Bearer '+secret,'content-type':'application/json'}},res=>{
      const chunks:Buffer[]=[];
      let bytes=0;
      res.on('error',reject).on('data',(chunk:Buffer)=>{
        bytes+=chunk.length;
        if(bytes>18432) return res.destroy(Error('Limit'));
        chunks.push(chunk);
      }).on('end',()=>{
        try {
          resolve({status:res.statusCode!,body:new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))});
        } catch {reject(Error('Encoding'));}
      });
    });
    req.on('error',reject).end(body);
  });
  try {
    const poll=await post('poll',{owner,device,boot});
    if(poll.status===204) return 'idle';
    if(poll.status!==200) return 'refused';
    const offer=Object.freeze(labOffer.parse(JSON.parse(poll.body)));
    deadline=Math.min(deadline,offer.deadline);
    if(offer.owner!==owner||offer.device!==device||offer.boot!==boot||offer.task!==task||
      left()<1 || db.prepare('SELECT 1 FROM lab_attempts WHERE job=?').get(offer.job)) return 'refused';
    const reservation=c.reserve(offer);
    if(reservation==='busy')
      return (await post('decide',{...offer,status:'busy'})).status===202?'busy':'unknown';
    z.string().uuid().parse(reservation);
    if(db.inTransaction || left()<1) return 'unknown';
    db.prepare('INSERT INTO lab_attempts(job,nonce,reservation) VALUES(?,?,?)').run(offer.job,offer.nonce,reservation);
    const grant={...offer,reservation};
    const delivery=await post('decide',{...grant,status:'ready'});
    if(delivery.status!==200) return 'unknown';
    const payload=labOffer.extend({reservation:z.string().uuid(),text:z.string().min(1)}).parse(JSON.parse(delivery.body));
    if(!Object.entries(grant).every(([k,v])=>Reflect.get(payload,k)===v) ||
      Buffer.byteLength(JSON.stringify(payload.text))>16384 || left()<1 || db.inTransaction) return 'unknown';
    const start=db.prepare('UPDATE lab_attempts SET started=1 WHERE job=? AND nonce=? AND reservation=? AND started=0');
    if(start.run(offer.job,offer.nonce,reservation).changes!==1 || left()<1) return 'unknown';
    const value=c.infer(payload.text);
    if(task==='planner'?typeof value!=='string'||Buffer.byteLength(value)>4096:typeof value==='string') return 'unknown';
    const ack=await post('result',labResult.parse({...grant,value}));
    return ack.status===202 && left()>0?'submitted':'unknown';
  } catch { return 'unknown'; }
}

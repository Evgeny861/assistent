// Isolated Fastify fixture only. Never registered by index.ts.
import type { FastifyInstance } from 'fastify';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { TestLocalClassifier } from './aiWorker.js';
import type { PlannerFixture } from './telegramDrafts.js';
import type { Offer } from './localJobs.js';

const id=z.string().uuid();
const identity=z.object({owner:z.string().regex(/^[1-9]\d{0,18}$/),device:id,boot:id}).strict();
const key=identity.extend({task:z.enum(["classifier","planner"]),job:id,epoch:z.number().int().positive(),lease:id,nonce:id,deadline:z.number().int()});
const decision=z.union([key.extend({status:z.enum(['busy','unavailable'])}).strict(),
  key.extend({status:z.literal('ready'),reservation:id}).strict()]);
const result=key.extend({reservation:id,value:z.union([z.object({}).passthrough(),z.string().max(4096)])}).strict();
type Admission=Awaited<ReturnType<TestLocalClassifier['admit']>>;
type Answer=Awaited<ReturnType<TestLocalClassifier['infer']>>;

export function loopbackClassifier(app:FastifyInstance, worker:z.infer<typeof identity>,
  secret:string, timeoutMs=5000):TestLocalClassifier {
  return loopback(app,worker,secret,timeoutMs,'classifier');
}

export function loopbackPlanner(app:FastifyInstance, worker:z.infer<typeof identity>,
  secret:string, timeoutMs=5000):PlannerFixture {
  const transport=loopback(app,worker,secret,timeoutMs,'planner');
  return {...transport,async infer(grant,prompt){
    const {lease,reservation,value}=await transport.infer(grant,prompt);
    if(typeof value!=='string') throw Error('Invalid planner response');
    return {lease,reservation,raw:value};
  }};
}

function loopback(app:FastifyInstance, worker:z.infer<typeof identity>,
  secret:string, timeoutMs:number, task:Offer['task']):TestLocalClassifier {
  if(!/^[a-f0-9]{64}$/.test(secret)||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)
    throw Error('Invalid lab configuration');
  const peer=identity.parse(worker);
  const expected=Buffer.from('Bearer '+secret);
  type Slot={
    key:z.infer<typeof key>; offer:Readonly<Offer>; until:number;
    admit:(a:Admission)=>void;
    reservation?:string;
    deliver?:(text:string|null)=>void;
    answer?:(a:Answer)=>void;
  };
  let slot:Slot|undefined;
  function active(){
    if(slot && (Date.now()>=slot.key.deadline || performance.now()>=slot.until)){
      slot.deliver?.(null);
      slot=undefined;
    }
    return slot;
  }
  app.post('/lab/classifier/:phase',{bodyLimit:8192,onRequest:async(req,res)=>{
    res.header('Cache-Control','no-store');
    const auth=Buffer.from(req.headers.authorization??'');
    if(req.socket.remoteAddress!=='127.0.0.1'||req.socket.localAddress!=='127.0.0.1'||
      req.headers.origin!==undefined||req.headers['content-type']!=='application/json'||
      auth.length!==expected.length||!timingSafeEqual(auth,expected)) return res.code(403).send({});
  }},async(req,res)=>{
    const {phase}=req.params as {phase:string};
    const parsed=(phase==='poll'?identity:phase==='decide'?decision:result).safeParse(req.body);
    if(!parsed.success) return res.code(400).send({});
    const data=parsed.data as z.infer<typeof identity> | z.infer<typeof decision> | z.infer<typeof result>;
    const s=active();
    const required=phase==='poll'?peer:s?.key;
    if(!required || !Object.entries(required).every(([k,v])=>Reflect.get(data,k)===v))
      return res.code(409).send({});
    if(phase==='poll') return s&&!s.reservation?s.key:res.code(204).send();
    if(!s) return res.code(409).send({});
    const {lease}=s.key;
    if(phase==='decide' && 'status' in data && !s.reservation){
      if(data.status!=='ready'){
        slot=undefined;
        s.admit({lease,status:data.status});
        return res.code(202).send({});
      }
      s.reservation=data.reservation;
      // Only the coordinator via infer, after SQLite commit, can resolve this response with text.
      const body=new Promise<string|null>(resolve=>{s.deliver=resolve;});
      s.admit({lease,status:'ready',reservation:data.reservation});
      const text=await body;
      if(!text || active()!==s) return res.code(409).send({});
      return {...s.key,reservation:s.reservation,text};
    }
    if(phase==='result' && 'value' in data && s.answer && data.reservation===s.reservation){
      if(task==='planner' ? typeof data.value!=='string'||Buffer.byteLength(data.value)>4096
                          : typeof data.value==='string') return res.code(400).send({});
      slot=undefined;
      s.answer({lease,reservation:data.reservation,value:data.value});
      return res.code(202).send({}); // queued for task validation only
    }
    return res.code(409).send({});
  });
  return {...peer,timeoutMs,
    async admit(offer){
      if(active()||offer.task!==task||offer.owner!==peer.owner||offer.boot!==peer.boot||
        offer.device!==peer.device||offer.deadline<=Date.now()) throw Error('No admission');
      const {job,epoch,lease,deadline}=offer;
      return new Promise<Admission>(admit=>{
        const s={offer,admit,key:{...peer,task,job,epoch,lease,deadline,nonce:randomUUID()},until:performance.now()+timeoutMs};
        slot=s;
        setTimeout(()=>{if(slot===s){slot.deliver?.(null);slot=undefined;}},timeoutMs).unref();
      });
    },
    async infer(grant,text){
      const s=active();
      if(!s?.deliver || s.answer || grant.reservation!==s.reservation ||
        !Object.entries(s.offer).every(([k,v])=>Reflect.get(grant,k)===v) ||
        Buffer.byteLength(JSON.stringify(text))>16384) throw Error('Invalid grant');
      return new Promise<Answer>(resolve=>{s.answer=resolve;s.deliver!(text);});
    }
  };
}

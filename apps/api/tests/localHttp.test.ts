import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {loopbackClassifier} from '../src/localHttp.js';
import {AiWorker} from '../src/aiWorker.js';
import {configurePolicy} from '../src/dataPolicy.js';

test('outbound synthetic worker over HTTP',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'http-classifier-'));
  Object.assign(process.env,{DB_PATH:join(dir,'base'),TELEGRAM_ALLOWED_USER_IDS:'11'});
  const {db,closeDb,addEntry}=await import('../src/db.js');
  t.after(()=>{closeDb();rmSync(dir,{recursive:true,force:true});});
  for(const mode of ['success','busy','unavailable','expired','lost']) await t.test(mode,async sub=>{
    const path=join(dir,mode);
    await db.backup(path);
    const open=()=>{const c=new Database(path);configurePolicy(c);return c;};
    let c=open();
    const secret=randomBytes(32).toString('hex');
    const peer={owner:'11',device:randomUUID(),boot:randomUUID()};
    const app=Fastify();
    const adapter=loopbackClassifier(app,peer,secret,1000);
    const url=await app.listen({host:'127.0.0.1',port:0});
    const launch=()=>{
      const w=new AiWorker(c,{pollMs:60000},undefined,adapter);
      assert.ok(w.start());w.kick();return w;
    };
    addEntry('11','synthetic sentinel',c);
    let w=launch();
    sub.after(async()=>{w.stop();await app.close();c.close();});
    const post=(phase:string,body:unknown,key=secret)=>fetch(url+'/lab/classifier/'+phase,{
      method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(body)});
    const state=()=>c.prepare('SELECT state FROM local_jobs').pluck().get();
    assert.equal((await post('poll',peer,'bad')).status,403);
    assert.equal((await post('poll',{...peer,owner:'22'})).status,409);
    assert.equal((await post('poll',{...peer,pad:'x'.repeat(9000)})).status,413);
    const offer=await (await post('poll',peer)).json() as Record<string,unknown>;
    assert.ok(offer.nonce);
    assert.ok(!JSON.stringify(offer).includes('sentinel'));
    const request={...offer,status:'ready',reservation:randomUUID()};
    assert.equal((await post('decide',{...request,nonce:randomUUID()})).status,409);
    if(mode==='busy'||mode==='unavailable'){
      assert.equal((await post('decide',{...offer,status:mode})).status,202);
      assert.equal(state(),'deferred');
      assert.equal((await post('decide',request)).status,409);
      return;
    }
    if(mode==='expired'){
      c.exec('UPDATE local_jobs SET untilMs=0');
      assert.equal((await post('decide',request)).status,409);
      assert.equal(state(),'offered');
      return;
    }
    const pair=await Promise.all([post('decide',request),post('decide',request)]);
    assert.deepEqual(pair.map(r=>r.status).sort(),[200,409]);
    assert.equal(state(),'issued');
    assert.equal((await pair.find(r=>r.ok)!.json() as {text:string}).text,'synthetic sentinel');
    const result={...offer,reservation:request.reservation,value:{title:'Тест',kind:'idea',confidence:1}};
    assert.equal((await post('result',{...result,lease:randomUUID()})).status,409);
    if(mode==='success') assert.equal((await post('result',result)).status,202);
    for(let i=0;i<200&&state()==='issued';i++) await pause(10);
    const expected=mode==='success'?'completed':'unknown';
    assert.equal(state(),expected);
    w.stop();c.close();c=open();w=launch();
    await pause(50);
    assert.equal((await post('poll',peer)).status,204);
    assert.equal((await post('decide',request)).status,409);
    assert.equal((await post('result',result)).status,409);
    assert.equal(state(),expected);
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AiWorker, type TestLocalClassifier } from '../src/aiWorker.js';
import { configurePolicy } from '../src/dataPolicy.js';
import { localJobs, type Issued } from '../src/localJobs.js';

test('AiWorker only sends after commit and fences issued work across restarts', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-ledger-'));
  const path=join(dir,'test.db');
  Object.assign(process.env,{DB_PATH:path,AI_CLOUD_OWNER_ID:'11',GEMINI_API_KEY:'synthetic',AI_PROVIDER_POLICY:'auto'});
  const network=t.mock.method(globalThis,'fetch',async()=>{throw Error('no network');});
  const {db,addEntry,closeDb}=await import('../src/db.js');
  const open=()=>{const c=new Database(path);configurePolicy(c);return c;};
  let peer=open();
  const workers:AiWorker[]=[];
  const stop=()=>workers.splice(0).forEach(w=>w.stop());
  t.after(()=>{stop();peer.close();closeDb();rmSync(dir,{recursive:true,force:true});});
  for(const injectedFirst of [false,true]) await t.test(
    (injectedFirst?'local':'legacy')+' holds response across competing start and pins mode across reopen', async sub=>{
      const file=join(dir,String(injectedFirst)+'.db');
      await db.backup(file);
      const connect=()=>{const c=new Database(file);configurePolicy(c);return c;};
      let a=connect(), b=connect();
      const held=Promise.withResolvers<void>();
      let cloud=0,local=0,offers=0;
      const value={title:'Тест',kind:'idea',confidence:1};
      sub.mock.method(globalThis,'fetch',async()=>{
        cloud++;
        await held.promise;
        return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(value)}]}}]});
      });
      const adapter:TestLocalClassifier={
        owner:'11',device:randomUUID(),boot:randomUUID(),timeoutMs:5000,
        async admit({lease}){offers++;return {lease,status:'ready',reservation:randomUUID()};},
        async infer({lease,reservation}){local++;await held.promise;return {lease,reservation,value};}
      };
      const launch=(c:Database.Database,injected:boolean)=>{
        const w=new AiWorker(c,{pollMs:60000},undefined,injected?adapter:undefined);
        workers.push(w);
        const ok=w.start();
        w.kick();
        return ok;
      };
      const pause=()=>new Promise(resolve=>setTimeout(resolve,10));
      const done=()=>a.prepare("SELECT count(*) FROM entries WHERE ai_state='done' AND classification_source=?")
        .pluck().get(injectedFirst?'local':'gemini');
      try {
        assert.equal(b.transaction(()=>launch(b,!injectedFirst))(),false);
        assert.equal(new AiWorker(b,{},undefined,{...adapter,boot:'invalid'}).start(),false);
        assert.equal(b.prepare('SELECT count(*) FROM classifier_worker_mode').pluck().get(),0);
        addEntry('11','ordinary synthetic note',a);
        launch(a,injectedFirst);
        for(let i=0;i<100 && !cloud && !local;i++) await pause();
        const admitted=launch(b,!injectedFirst);
        await pause();
        const calls=[cloud,local,offers];
        held.resolve();
        for(let i=0;i<100 && !done();i++) await pause();
        assert.deepEqual(calls,injectedFirst?[0,1,1]:[1,0,0]);
        assert.equal(admitted,false);
        assert.equal(done(),1);
        stop();a.close();b.close();
        a=connect();b=connect();
        addEntry('11','another synthetic note',a);
        assert.equal(launch(b,!injectedFirst),false);
        await pause();
        assert.deepEqual([cloud,local,offers],calls);
        assert.equal(launch(a,injectedFirst),true);
        for(let i=0;i<100 && done()!==2;i++) await pause();
        assert.equal(done(),2);
      } finally {held.resolve();stop();a.close();b.close();}
    });
  const row=(id:string)=>db.prepare(`SELECT ai_state,classification_source,ai_attempts,next_ai_at,
    j.state,j.receipt,e.title FROM entries e LEFT JOIN local_jobs j ON j.target=e.id WHERE e.id=?`).get(id) as any;
  const wait=async(id:string,state:string)=>{
    for(let n=0;n<100 && row(id).state!==state;n++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(row(id).state,state);
  };
  let offers=0, bodies=0;
  let mode='busy';
  let grant:Issued;
  const checks:boolean[]=[];
  const adapter:TestLocalClassifier={
    owner:'11',device:randomUUID(),boot:randomUUID(),timeoutMs:60,
    async admit(offer){
      offers++;
      checks.push(!JSON.stringify(offer).includes('sentinel') && row(offer.target).state==='offered');
      if(mode==='owner') adapter.owner='22';
      if(mode==='edit') db.prepare("UPDATE entries SET updated_at='new' WHERE id=?").run(offer.target);
      if(mode==='revoke') db.prepare("UPDATE entries SET data_policy='local-only' WHERE id=?").run(offer.target);
      return {lease:offer.lease,status:mode==='busy'||mode==='unavailable'?mode:'ready',reservation:randomUUID()};
    },
    async infer(key,text){
      bodies++;
      grant=key;
      checks.push(text==='sentinel' && row(key.target).state==='issued' && !localJobs(db).unavailable(key));
      if(mode==='timeout') return new Promise(()=>{});
      if(mode==='crash') localJobs(db).recover();
      if(mode==='stale') db.prepare("UPDATE entries SET updated_at='changed' WHERE id=?").run(key.target);
      return {lease:mode==='wrong'?'wrong':key.lease,reservation:key.reservation,
        value:{title:'Принято',kind:'idea',confidence:1,...(mode==='invalid'?{reasoning:'forbidden'}:{})}};
    }
  };
  const start=(injected=true,connection=peer)=>{
    const worker=new AiWorker(connection,{pollMs:60000},undefined,injected?adapter:undefined);
    workers.push(worker);
    worker.start();
    worker.kick();
  };
  const add=()=>addEntry('11','sentinel').id;
  const foreign=addEntry('22','foreign-sentinel').id;
  start();stop();
  assert.equal(offers,0);
  assert.equal(row(foreign).state,null);
  db.prepare('DELETE FROM entries WHERE id=?').run(foreign);
  const first=add();
  start();await wait(first,'deferred');stop();
  assert.ok(Date.parse(row(first).next_ai_at)>Date.now());
  assert.equal(row(first).ai_state,'pending');
  assert.equal(row(first).ai_attempts,0);
  peer.close();peer=open();
  start();start(false,db);stop();
  assert.equal(offers,1);assert.equal(bodies,0);
  const real=Date.now();
  t.mock.timers.enable({apis:['Date'],now:real+36000});
  mode='ok';
  start();start(true,db);
  await wait(first,'completed');stop();
  assert.equal(row(first).classification_source,'local');
  assert.equal(bodies,1);
  assert.equal(row(first).title,'Принято');
  assert.equal(localJobs(db).complete(grant!,row(first).receipt,()=>{throw Error('duplicate');}),'duplicate');
  t.mock.timers.reset();

  db.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF receipt ON local_jobs
    WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT,'fixture'); END`);
  const rollback=add();
  start();await wait(rollback,'unknown');stop();
  assert.equal(row(rollback).title,'sentinel');
  assert.equal(row(rollback).receipt,null);
  db.exec('DROP TRIGGER fail_receipt');

  for(mode of ['timeout','wrong','invalid','crash','stale']){
    const id=add(), before=bodies;
    start();await wait(id,'unknown');stop();
    assert.equal(row(id).ai_state,'pending');
    assert.equal(row(id).classification_source,null);
    peer.close();peer=open();
    start();start(false,db);
    await new Promise(resolve=>setTimeout(resolve,15));stop();
    assert.equal(bodies,before+1);
    assert.equal(row(id).ai_state,'pending');
  }
  const before=bodies;
  for(mode of ['edit','revoke','unavailable','owner']){
    const id=add();
    start();await new Promise(resolve=>setTimeout(resolve,15));stop();
    adapter.owner='11';
    assert.equal(row(id).state,mode==='unavailable'?'deferred':'offered');
    assert.equal(row(id).ai_state,'pending');
  }
  assert.equal(bodies,before);
  assert.ok(checks.every(Boolean));
  assert.equal(network.mock.callCount(),0);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM local_jobs').all()),/sentinel|forbidden/);
});

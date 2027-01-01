import { ensureCategory } from '../src/categories.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AiWorker, type TestLocalClassifier } from '../src/aiWorker.js';
import { configurePolicy } from '../src/dataPolicy.js';
import { localJobs, type Offer } from '../src/localJobs.js';

test('one synthetic cloud issue only on explicit pre-body unavailability',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'classifier-cloud-'));
  Object.assign(process.env,{DB_PATH:join(dir,'template.db'),AI_CLOUD_OWNER_ID:'11',
    GEMINI_API_KEY:'synthetic',AI_PROVIDER_POLICY:'auto'});
  const network=t.mock.method(globalThis,'fetch',async()=>{throw Error('no network');});
  const {db,addEntry,closeDb}=await import('../src/db.js');
  t.after(()=>{closeDb();rmSync(dir,{recursive:true,force:true});});
  for(const mode of ['eligible','private','mixed','busy','revoked','global','owner','stale','wrongLease',
    'localTimeout','admitTimeout','lost','invalid','wrongNonce','rollback','crash','lateRevoke']){
    await t.test(mode,async()=>{
      const path=join(dir,mode+'.db');
      await db.backup(path);
      const open=()=>{const c=new Database(path);configurePolicy(c);return c;};
      let a=open(), b=open();
      const add=()=>addEntry('11','only original',a,undefined,mode==='private');
      const id=add().id;
      const foreign=addEntry('22','foreign',a).id;
      if(mode==='mixed') {
        const category=ensureCategory(a,'11','Private');
        a.prepare("UPDATE categories SET data_policy='local-only' WHERE id=?").run(category.id);
        a.prepare('UPDATE entries SET category_id=? WHERE id=?').run(category.id,id);
      }
      if(mode==='rollback') a.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF receipt ON local_jobs
        BEGIN SELECT RAISE(ABORT,'fixture'); END`);
      const row=()=>b.prepare(`SELECT j.*,e.ai_state,e.classification_source,e.title FROM entries e
        LEFT JOIN local_jobs j ON j.target=e.id WHERE e.id=?`).get(id) as any;
      const revoke=()=>b.prepare("UPDATE entries SET data_policy='local-only' WHERE id=?").run(id);
      let offers=0,local=0,cloud=0,committed=false;
      let offer:Offer;
      const adapter:TestLocalClassifier={
        owner:'11',device:randomUUID(),boot:randomUUID(),timeoutMs:50,
        async admit(o){
          offer=o;offers++;
          if(mode==='revoked') revoke();
          if(mode==='owner') {await Promise.resolve();adapter.owner='22';}
          if(mode==='global') process.env.AI_PROVIDER_POLICY='local-only';
          if(mode==='stale') b.prepare("UPDATE entries SET updated_at='changed' WHERE id=?").run(id);
          if(mode==='admitTimeout') return new Promise(()=>{});
          if(mode==='localTimeout') return {lease:o.lease,status:'ready',reservation:randomUUID()};
          return {lease:mode==='wrongLease'?randomUUID():o.lease,status:mode==='busy'?'busy':'unavailable'};
        },
        async infer(){local++;return new Promise(()=>{});},
        async cloudMock(reservation,text){
          cloud++;
          const r=row(), jobs=localJobs(b);
          committed=r.state==='cloud' && r.reservation===reservation && text==='only original' &&
            arguments.length===2 && !jobs.issue(offer,randomUUID()) && !jobs.issueCloudClassifier(offer);
          if(mode==='lost') return new Promise(()=>{});
          if(mode==='lateRevoke') revoke();
          return {reservation:mode==='wrongNonce'?randomUUID():reservation,
            value:{title:'Принято',kind:'note',confidence:1,...(mode==='invalid'?{reasoning:'hidden'}:{})}};
        }
      };
      const workers:AiWorker[]=[];
      const start=(c:Database.Database)=>{
        const worker=new AiWorker(c,{pollMs:60000},undefined,adapter);
        workers.push(worker);assert.equal(worker.start(),true);
      };
      const stop=()=>workers.splice(0).forEach(w=>w.stop());
      try {
        if(mode==='crash'){
          const jobs=localJobs(a);
          const key=jobs.enqueue('11','classifier',id,Date.now()+60000,'entry-only')!;
          const o=jobs.offer(key,adapter.device,adapter.boot)!;
          assert.equal(jobs.issueCloudClassifier({...o,owner:'22'}),undefined);
          assert.ok(jobs.issueCloudClassifier(o)); // stop before handing off
          assert.equal(row().state,'cloud');
        } else {
          start(a);start(b);
          await new Promise(resolve=>setTimeout(resolve,90));
          stop();
        }
        const sent=['eligible','lost','invalid','wrongNonce','rollback','lateRevoke'].includes(mode);
        assert.equal(cloud,Number(sent));
        assert.equal(committed,sent);
        assert.equal(local,Number(mode==='localTimeout'));
        assert.equal(row().ai_state,mode==='eligible'?'done':'pending');
        assert.equal(row().classification_source,mode==='eligible'?'cloud-mock':null);
        assert.equal(row().title,mode==='eligible'?'Принято':'only original');
        assert.equal(b.prepare('SELECT job FROM local_jobs WHERE target=?').get(foreign),undefined);
        if(mode==='eligible'){
          const r=row();
          assert.equal(localJobs(b).complete(r,r.receipt,()=>{throw Error('duplicate');}),'duplicate');
        } else {
          assert.equal(row().receipt,null);
          if(sent || local) assert.equal(row().state,'unknown');
        }
        if(sent || local || mode==='crash'){
          a.close();b.close();a=open();b=open();
          start(a);start(b);
          await new Promise(resolve=>setTimeout(resolve,15));stop();
          assert.equal(offers,Number(mode!=='crash'));
          assert.equal(cloud,Number(sent));
          assert.equal(local,Number(mode==='localTimeout'));
          assert.equal(localJobs(b).recover(),Number(mode==='crash'));
        }
      } finally { stop();a.close();b.close();process.env.AI_PROVIDER_POLICY='auto'; }
    });
  }
  for(const mode of ['off','lost','busy','unknown','stale','future','partial','ambiguous','missing','foreign',
    'ready','readyRefusal','change','afterCommit','private','revoke','localWon','writeFail']){
    await t.test('readiness '+mode,async()=>{
      const path=join(dir,'ready-'+mode+'.db');
      await db.backup(path);
      const open=()=>{const c=new Database(path);configurePolicy(c);return c;};
      let a=open(), b=open();
      const id=addEntry('11','only original',a,undefined,mode==='private').id;
      const row=()=>b.prepare(`SELECT j.*,e.ai_state,e.classification_source,e.next_ai_at FROM entries e
        JOIN local_jobs j ON j.target=e.id WHERE e.id=?`).get(id) as any;
      if(mode==='writeFail') a.exec(`CREATE TRIGGER deny BEFORE UPDATE ON local_jobs
        WHEN NEW.state='cloud' BEGIN SELECT RAISE(ABORT,'fixture'); END`);
      const device=randomUUID(),boot=randomUUID(),at=Date.now();
      const value={title:'Ответ',kind:'note',confidence:1};
      let reads=0,admit=0,local=0,cloud=0,proof=false;
      let old:Offer;
      const adapter:TestLocalClassifier={
        owner:'11',device,boot,timeoutMs:200,
        readinessMock(){
          reads++;
          if(reads===1){
            const r=row();
            old={job:r.job,owner:r.owner,task:r.task,target:r.target,revision:r.revision,
              scope:r.scope,deadline:r.deadline,epoch:r.epoch,lease:r.lease,device,boot};
            if(mode==='localWon') localJobs(b).issue(old,randomUUID());
            if(mode==='revoke') b.prepare("UPDATE entries SET data_policy='local-only' WHERE id=?").run(id);
          }
          if(mode==='missing') return;
          const changed=(mode==='change' && reads>=2) || (mode==='afterCommit' && reads>=3);
          return {owner:mode==='foreign'?'22':'11',device,boot,complete:mode!=='partial',
            generation:changed?2:1,at:at+(mode==='stale'?-5000:mode==='future'?5000:0),
            status:changed || mode.startsWith('ready')?'ready':['busy','unknown'].includes(mode)?mode:'no-ready',
            ...(mode==='ambiguous'?{other:'ready'}:{})};
        },
        async admit({lease}){
          admit++;
          return mode==='readyRefusal'?{lease,status:'unavailable'}:{lease,status:'ready',reservation:randomUUID()};
        },
        async infer({lease,reservation}){local++;return {lease,reservation,value};},
        async cloudMock(reservation,text){
          cloud++;
          const r=row();
          proof=r.state==='cloud' && r.reservation===reservation && text==='only original' &&
            !localJobs(b).issue(old,randomUUID()) && !localJobs(b).issueCloudClassifier(old);
          if(mode==='lost') throw Error('lost');
          return {reservation,value};
        }
      };
      const start=(c:Database.Database)=>{
        const w=new AiWorker(c,{pollMs:60000},undefined,adapter);
        assert.ok(w.start());return w;
      };
      const run=async()=>{
        const one=start(a),two=start(b);
        await new Promise(resolve=>setTimeout(resolve,15));
        one.stop();two.stop();
      };
      try {
        await run();
        const sent=mode==='off'||mode==='lost';
        assert.equal(proof,sent);
        assert.equal(admit,Number(mode.startsWith('ready')));
        assert.equal(local,Number(mode==='ready'));
        assert.equal(cloud,Number(sent));
        assert.equal(row().classification_source,mode==='off'?'cloud-mock':mode==='ready'?'local':null);
        if(mode==='writeFail'||mode==='revoke') assert.equal(row().state,'offered');
        else if(mode==='localWon') assert.equal(row().state,'issued');
        else if(mode==='afterCommit'||mode==='lost') assert.equal(row().state,'unknown');
        else if(mode==='ready'||mode==='off') assert.equal(row().state,'completed');
        else {
          assert.equal(row().state,'deferred');
          assert.ok(Date.parse(row().next_ai_at)>Date.now());
        }
        if(sent || mode==='afterCommit'||mode==='localWon'){
          a.close();b.close();a=open();b=open();
          const before=reads;
          await run();
          assert.equal(reads,before);
          assert.equal(cloud,Number(sent));
          assert.equal(localJobs(b).issue(old,randomUUID()),undefined);
        }
      } finally {a.close();b.close();}
    });
  }
  assert.equal(network.mock.callCount(),0);
});

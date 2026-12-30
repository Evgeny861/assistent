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
  assert.equal(network.mock.callCount(),0);
});

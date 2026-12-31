import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type {PlannerFixture} from '../src/telegramDrafts.js';

test('isolated planner job to Telegram draft',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'a4b-'));
  const file=join(dir,'db');
  Object.assign(process.env,{DB_PATH:file,AI_CLOUD_OWNER_ID:'11',AI_PROVIDER_POLICY:'auto',TELEGRAM_ALLOWED_USER_IDS:'11'});
  const network=t.mock.method(globalThis,'fetch',async()=>{throw Error('no provider');});
  const {db,closeDb,addEntry}=await import('../src/db.js');
  const {configurePolicy}=await import('../src/dataPolicy.js');
  const {localJobs}=await import('../src/localJobs.js');
  const {telegramDrafts,runPlannerJob,prepareLocalPreview,deliverPreview}=await import('../src/telegramDrafts.js');
  const open=()=>{const c=new Database(file);configurePolicy(c);return c;};
  let other=open();
  t.after(()=>{other.close();closeDb();rmSync(dir,{recursive:true,force:true});});
  const owner='11',zone='Europe/Moscow', drafts=telegramDrafts(db,true);
  const note=addEntry(owner,'ремонт кухни');
  const foreign=addEntry('22','ремонт балкона');
  for(const mode of ['foreign','expired','busy','unavailable','stale','epoch','invalid','timeout','restart',
    'lost','wrong-ref','wrong-lease','rollback','success']) await t.test(mode,async()=>{
    const {revision}=drafts.begin(owner,'Запиши ремонт',undefined,Date.now()-(mode==='expired'?960000:0));
    const row=()=>other.prepare('SELECT * FROM local_jobs WHERE target=?').get(revision) as any;
    const raw=JSON.stringify({decision:{action:'draft',classification:{title:'План',kind:'note',confidence:1}}});
    let bodies=0,visible=false,privateOffer=false,committed=false;
    const peer:PlannerFixture={
      owner:mode==='foreign'?'22':owner,device:randomUUID(),boot:randomUUID(),timeoutMs:mode==='timeout'?20:5000,
      async admit(offer){
        privateOffer=JSON.stringify(offer).includes('ремонт');
        if(mode==='stale') telegramDrafts(other,true).begin(owner,'newer');
        return {lease:offer.lease,status:mode==='busy'||mode==='unavailable'?mode:'ready',reservation:randomUUID()};
      },
      async infer(key,prompt){
        bodies++;
        if(mode==='rollback') db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE ON local_jobs
          WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT,'test'); END;`);

        committed=row().state==='issued' && row().reservation===key.reservation && row().cloudEligible===0;
        visible=prompt.includes(note.id)&&!prompt.includes(foreign.id);
        if(mode==='timeout') return new Promise(()=>{});
        if(mode==='epoch') addEntry(owner,'other',other);
        if(mode==='restart'){
          other.close();other=open();
          localJobs(other).recover();
        }
        return {lease:mode==='wrong-lease'?randomUUID():key.lease,reservation:key.reservation,raw:mode==='invalid'?'{}':raw};
      },
      reference(id){
        if(mode==='lost') return;
        return {owner,revision:mode==='wrong-ref'?randomUUID():id,messageId:51};
      }
    };
    const run=(c:Database.Database)=>runPlannerJob(c,owner,revision,zone,'ремонт',peer);
    const first=run(db);
    if(mode==='success') assert.equal(await run(other),'refused');
    const result=await first;
    assert.equal(privateOffer,false);
    if(mode==='foreign'||mode==='expired'){assert.equal(row(),undefined);return;}
    if(mode==='busy'||mode==='unavailable'||mode==='stale'){
      assert.equal(bodies,0);
      assert.equal(row().state,mode==='stale'?'offered':'deferred');
      assert.equal(await run(other),'refused');
      return;
    }
    assert.ok(committed && visible);
    if(mode==='rollback') db.exec('DROP TRIGGER reject_receipt');
    if(mode==='success'){
      assert.equal(result,'installed');
      const r=row();
      assert.equal(r.state,'completed');
      assert.equal(localJobs(other).complete(r,r.receipt,()=>assert.fail()),'duplicate');
      const current=drafts.get(owner)!;
      assert.equal(current.messageId,51);
      assert.notEqual(current.revision,revision);
      const saved=drafts.confirm(owner,current.revision)!;
      assert.equal(other.prepare('SELECT data_policy FROM entries WHERE id=?').pluck().get(saved.id),'local-only');
      assert.equal(drafts.confirm(owner,current.revision),undefined);
    }else if(mode==='lost'||mode==='wrong-ref'){
      assert.equal(result,'unknown');
      assert.equal(row().state,'completed');
      assert.ok(row().receipt);
      const draft=drafts.get(owner)!;
      assert.equal(draft.messageId,null);
      assert.equal(draft.state.previewDelivery?.phase,'issued');
      assert.equal(drafts.confirm(owner,draft.revision),undefined);
    }else{
      assert.equal(result,'unknown');
      assert.equal(row().state,'unknown');
      assert.equal(row().receipt,null);
      assert.equal(drafts.get(owner)?.revision,revision);
      assert.equal(prepareLocalPreview(db,owner,revision,zone),undefined);
    }
    assert.equal(await run(other),'refused');
    assert.equal(bodies,1);
  });
  for(const mode of ['lost','failure','context','replace','expiry','owner','group','nonce','bad-id','success']) await t.test('delivery '+mode,async sub=>{
    const revision=drafts.begin(owner,'ремонт').revision;
    let calls=0, bodies=0;
    const peer:PlannerFixture={owner,device:randomUUID(),boot:randomUUID(),timeoutMs:5000,
      async admit({lease}){return {lease,status:'ready',reservation:randomUUID()};},
      async infer({lease,reservation}){
        bodies++;
        return {lease,reservation,raw:JSON.stringify({decision:{action:'draft',classification:{title:'Дом',kind:'note',confidence:1}}})};
      }};
    const run=()=>runPlannerJob(db,owner,revision,zone,'ремонт',peer);
    assert.equal(await run(),'pending');
    const pending=drafts.get(owner)!;
    assert.equal(pending.messageId,null);
    assert.equal(drafts.confirm(owner,pending.revision),undefined);
    other.close();other=open();
    if(mode==='failure') other.exec(`CREATE TEMP TRIGGER deny BEFORE UPDATE ON telegram_drafts
      BEGIN SELECT RAISE(ABORT,'test'); END;`);
    let seen=false;
    const first=deliverPreview(other,owner,pending.revision,async request=>{
      calls++;
      seen=drafts.get(owner)?.state.previewDelivery?.phase==='issued' &&
        !!db.prepare("SELECT receipt FROM local_jobs WHERE job=? AND state='completed'").pluck().get(request.state.previewDelivery!.job);
      if(mode==='lost') throw Error('lost');
      if(mode==='context') addEntry(owner,'changed');
      if(mode==='replace') drafts.begin(owner,'new');
      if(mode==='expiry') sub.mock.method(Date,'now',()=>pending.state.expiresAt!);
      return {owner:mode==='owner'?'22':owner,revision:request.revision,nonce:mode==='nonce'?randomUUID():request.nonce,
        chatType:mode==='group'?'group' as 'private':'private',messageId:mode==='bad-id'?0:61};
    });
    if(mode!=='failure'){
      assert.ok(seen);
      assert.equal(drafts.confirm(owner,pending.revision),undefined);
      assert.equal(await deliverPreview(db,owner,pending.revision,async()=>{calls++;return;}),'refused');
    }
    assert.equal(await first,mode==='success'?'installed':'unknown');
    if(mode==='expiry') sub.mock.restoreAll();
    other.close();other=open();
    if(mode!=='failure') assert.equal(await deliverPreview(other,owner,pending.revision,async()=>{calls++;return;}),'refused');
    assert.equal(calls,mode==='failure'?0:1);
    assert.equal(await run(),'refused');
    assert.equal(bodies,1);
    if(mode==='success') assert.ok(drafts.confirm(owner,pending.revision));
    assert.equal(drafts.confirm(owner,pending.revision),undefined);
  });
  assert.equal(network.mock.callCount(),0);
});

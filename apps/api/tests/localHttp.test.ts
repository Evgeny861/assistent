import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {loopbackClassifier,loopbackPlanner} from '../src/localHttp.js';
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
    assert.equal(offer.task,'classifier');
    assert.equal((await post('decide',{...offer,task:'planner',status:'busy'})).status,409);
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
  const {telegramDrafts,runPlannerJob}=await import('../src/telegramDrafts.js');
  for(const mode of ['pending','lost','invalid']) await t.test('planner '+mode,async sub=>{
    const path=join(dir,'planner-'+mode);
    await db.backup(path);
    const open=()=>{const c=new Database(path);configurePolicy(c);return c;};
    let c=open();
    const secret=randomBytes(32).toString('hex');
    const peer={owner:'11',device:randomUUID(),boot:randomUUID()};
    const app=Fastify();
    const planner=loopbackPlanner(app,peer,secret,1500);
    const url=await app.listen({host:'127.0.0.1',port:0});
    sub.after(async()=>{await app.close();c.close();});
    const post=(phase:string,body:unknown)=>fetch(url+'/lab/classifier/'+phase,{
      method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(body)});
    const {revision}=telegramDrafts(c,true).begin('11','Запиши синтетический маркер');
    const run=()=>runPlannerJob(c,'11',revision,'Europe/Moscow','',planner);
    const pending=run();
    const offer=await (await post('poll',peer)).json() as Record<string,unknown>;
    assert.equal(offer.task,'planner');
    assert.ok(!JSON.stringify(offer).includes('маркер'));
    const grant={...offer,reservation:randomUUID()};
    assert.equal((await post('decide',{...grant,status:'ready',task:'classifier'})).status,409);
    const ready={...grant,status:'ready'};
    const body=await post('decide',ready);
    assert.match(await body.text(),/маркер/);
    const other=open();
    assert.equal(other.prepare("SELECT state FROM local_jobs WHERE target=? AND reservation=?").pluck().get(revision,grant.reservation),'issued');
    other.close();
    const value=mode==='invalid'?'{}':JSON.stringify({decision:{action:'draft',classification:{title:'План',kind:'note',confidence:1}}});
    assert.equal((await post('result',{...grant,task:'classifier',value:{}})).status,409);
    assert.equal((await post('result',{...grant,value:{}})).status,400);
    if(mode!=='lost') assert.equal((await post('result',{...grant,value})).status,202);
    assert.equal(await pending,mode==='pending'?'pending':'unknown');
    c.close();c=open();
    assert.equal(c.prepare('SELECT state FROM local_jobs WHERE target=?').pluck().get(revision),mode==='pending'?'completed':'unknown');
    assert.equal(telegramDrafts(c,true).get('11')?.state.previewDelivery?.phase,mode==='pending'?'pending':undefined);
    assert.equal(await run(),'refused');
    assert.equal((await post('poll',peer)).status,204);
    assert.equal((await post('decide',ready)).status,409);
    assert.equal((await post('result',{...grant,value})).status,409);
  });
  const {execFileSync}=await import('node:child_process');
  const {readFileSync,writeFileSync}=await import('node:fs');
  const {X509Certificate}=await import('node:crypto');
  const {request}=await import('node:https');
  const ssl=(...args:string[])=>execFileSync('openssl',args,{cwd:dir,stdio:'ignore'});
  const read=(name:string)=>readFileSync(join(dir,name));
  function credentials(name:string,self=false){
    ssl('req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes',
      '-keyout',name+'.key','-subj','/CN='+name,'-out',name+'.req',
      ...(self?['-x509','-days','1','-addext','basicConstraints=critical,CA:TRUE']:[]));
    if(!self){
      writeFileSync(join(dir,'ext'),name==='server'?'extendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1':'extendedKeyUsage=clientAuth');
      ssl('x509','-req','-in',name+'.req','-CA','root.req','-CAkey','root.key','-CAcreateserial',
        '-days','1','-extfile','ext','-out',name+'.crt');
    }
    return {key:read(name+'.key'),cert:read(name+(self?'.req':'.crt'))};
  }
  const ca=credentials('root',true).cert, server=credentials('server'), client=credentials('client');
  const foreign=credentials('foreign'), unknown=credentials('unknown',true);
  for(const mode of ['success','before','issued','result']) await t.test('mTLS '+mode,async sub=>{
    const path=join(dir,'tls-'+mode);
    await db.backup(path);
    const open=()=>{const c=new Database(path);configurePolicy(c);return c;};
    let c=open();
    const peer={owner:'11',device:randomUUID(),boot:randomUUID()};
    const permit=Object.freeze({...peer,task:'planner' as const,fingerprint256:new X509Certificate(client.cert).fingerprint256});
    let revoked=false;
    const secret=randomBytes(32).toString('hex');
    const app=Fastify({https:{...server,ca,requestCert:true,rejectUnauthorized:true}});
    const planner=loopbackPlanner(app,peer,secret,1800,()=>revoked?undefined:permit);
    const url=await app.listen({host:'127.0.0.1',port:0});
    sub.after(async()=>{await app.close();c.close();});
    const post=(phase:string,data:unknown,creds=client,servername?:string)=>new Promise<{status:number;text:string}>((resolve,reject)=>{
      const req=request(url+'/lab/classifier/'+phase,{method:'POST',agent:false,...creds,ca,servername,
        rejectUnauthorized:true,headers:{authorization:'Bearer '+secret,'content-type':'application/json',
          'x-forwarded-client-cert':permit.fingerprint256}},res=>{
        let text='';
        res.setEncoding('utf8').on('data',chunk=>text+=chunk).on('end',()=>resolve({status:res.statusCode!,text}));
      });
      req.on('error',reject).end(JSON.stringify(data));
    });
    if(mode==='success'){
      await assert.rejects(post('poll',peer,unknown));
      await assert.rejects(post('poll',peer,client,'wrong.invalid'),{code:'ERR_TLS_CERT_ALTNAME_INVALID'});
      assert.equal((await post('poll',peer,foreign)).status,403);
      for(const change of [{owner:'22'},{device:randomUUID()},{boot:randomUUID()}])
        assert.equal((await post('poll',{...peer,...change})).status,409);
    }
    const {revision}=telegramDrafts(c,true).begin('11','Запиши маркер');
    const infer=planner.infer;
    planner.infer=async(g,p)=>{
      if(mode==='issued') revoked=true;
      return infer(g,p);
    };
    const run=()=>runPlannerJob(c,'11',revision,'Europe/Moscow','',planner);
    const pending=run();
    const poll=await post('poll',peer);
    assert.equal(poll.status,200);
    assert.ok(!poll.text.includes('маркер'));
    const grant={...JSON.parse(poll.text),reservation:randomUUID()};
    if(mode==='before') revoked=true;
    const response=await post('decide',{...grant,status:'ready'});
    const denied=mode==='before'||mode==='issued';
    assert.equal(response.status,denied?403:200);
    assert.equal(response.text.includes('маркер'),!denied);
    if(mode==='result') revoked=true;
    const value=JSON.stringify({decision:{action:'draft',classification:{title:'План',kind:'note',confidence:1}}});
    assert.equal((await post('result',{...grant,value})).status,revoked?403:202);
    assert.equal(await pending,mode==='before'?'refused':revoked?'unknown':'pending');
    c.close();c=open();
    const state=c.prepare('SELECT state FROM local_jobs WHERE target=?').pluck().get(revision);
    if(mode==='before') assert.equal(state,'offered');
    else {
      assert.equal(state,revoked?'unknown':'completed');
      assert.equal(await run(),'refused');
    }
    assert.equal((await post('poll',peer)).status,revoked?403:204);
  });
});

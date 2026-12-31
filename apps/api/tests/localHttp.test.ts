import {initLabPermits,changeLabPermit,pinLabPermit} from '../src/labPermits.js';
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
  const {request,Agent}=await import('node:https');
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
    initLabPermits(c);
    const admin=open(), reader=open();
    const agent=new Agent({keepAlive:true,maxSockets:1});
    sub.after(()=>{agent.destroy();admin.close();reader.close();});
    assert.equal(pinLabPermit(reader)(),undefined);
    assert.ok(changeLabPermit(admin,0,permit));
    const rotated={...permit,fingerprint256:new X509Certificate(foreign.cert).fingerprint256};
    assert.equal(changeLabPermit(c,0,rotated),false);
    assert.equal(changeLabPermit(c,1,{...rotated,owner:'22'}),false);
    const revoked=mode!=='success';
    const revoke=()=>assert.ok(changeLabPermit(admin,1,permit,true));
    let reused=false;
    const secret=randomBytes(32).toString('hex');
    const app=Fastify({https:{...server,ca,requestCert:true,rejectUnauthorized:true}});
    const planner=loopbackPlanner(app,peer,secret,1800,pinLabPermit(reader));
    const url=await app.listen({host:'127.0.0.1',port:0});
    sub.after(async()=>{await app.close();c.close();});
    const post=(phase:string,data:unknown,creds=client,servername?:string,base=url)=>new Promise<{status:number;text:string}>((resolve,reject)=>{
      const req=request(base+'/lab/classifier/'+phase,{method:'POST',agent,...creds,ca,servername,
        rejectUnauthorized:true,headers:{authorization:'Bearer '+secret,'content-type':'application/json',
          'x-forwarded-client-cert':permit.fingerprint256}},res=>{
        reused=req.reusedSocket;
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
      if(mode==='issued') revoke();
      return infer(g,p);
    };
    const run=()=>runPlannerJob(c,'11',revision,'Europe/Moscow','',planner);
    const pending=run();
    const poll=await post('poll',peer);
    assert.equal(poll.status,200);
    assert.ok(!poll.text.includes('маркер'));
    const grant={...JSON.parse(poll.text),reservation:randomUUID()};
    if(mode==='before') revoke();
    const response=await post('decide',{...grant,status:'ready'});
    const denied=mode==='before'||mode==='issued';
    assert.equal(response.status,denied?403:200);
    assert.equal(response.text.includes('маркер'),!denied);
    if(mode==='result') revoke();
    const value=JSON.stringify({decision:{action:'draft',classification:{title:'План',kind:'note',confidence:1}}});
    assert.equal((await post('result',{...grant,value})).status,revoked?403:202);
    assert.ok(reused);
    assert.equal(await pending,mode==='before'?'refused':revoked?'unknown':'pending');
    c.close();c=open();
    const state=c.prepare('SELECT state FROM local_jobs WHERE target=?').pluck().get(revision);
    if(mode==='before') assert.equal(state,'offered');
    else {
      assert.equal(state,revoked?'unknown':'completed');
      assert.equal(await run(),'refused');
    }
    assert.equal((await post('poll',peer)).status,revoked?403:204);
    if(revoked) assert.equal(pinLabPermit(c)(),undefined);
    else {
      assert.ok(changeLabPermit(admin,1,rotated));
      assert.equal((await post('poll',peer)).status,403);
      assert.ok(reused);
    }
    assert.equal(changeLabPermit(c,2,permit),false);
    assert.throws(()=>admin.exec('DELETE FROM lab_permits'));
    assert.throws(()=>admin.exec('UPDATE lab_permits SET epoch=1'));
    if(!revoked){
      c.close();c=open();
      const fresh=pinLabPermit(c);
      assert.equal(fresh()?.epoch,2);
      assert.equal(fresh()?.fingerprint256,rotated.fingerprint256);
      const next=Fastify({https:{...server,ca,requestCert:true,rejectUnauthorized:true}});
      loopbackPlanner(next,peer,secret,1800,fresh);
      const nextUrl=await next.listen({host:'127.0.0.1',port:0});
      sub.after(()=>next.close());
      assert.equal((await post('poll',peer,client,undefined,nextUrl)).status,403);
      assert.equal((await post('poll',peer,foreign,undefined,nextUrl)).status,204);
      c.close();
      assert.equal((await post('poll',peer,foreign,undefined,nextUrl)).status,403);
      c=open();
    }
  });
  const {pollOnce,initLabWorker}=await import('../src/labWorker.js');
  for(const mode of ['ok','busy','mismatch','lost','beforeReserve','afterReserve','busyLost']) await t.test('outbound '+mode,async sub=>{
    const path=join(dir,'outbound-'+mode);
    await db.backup(path);
    const c=new Database(path);
    configurePolicy(c);
    initLabPermits(c);
    const peer={owner:'11',device:randomUUID(),boot:randomUUID(),task:'planner' as const};
    assert.ok(changeLabPermit(c,0,{...peer,fingerprint256:new X509Certificate(client.cert).fingerprint256}));
    const app=Fastify({https:{...server,ca,requestCert:true,rejectUnauthorized:true}});
    let replay:string|undefined;
    let release!:()=>void,arrivals=0;
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    app.addHook('onSend',async(req,res,data)=>{
      if(mode==='ok' && req.url.endsWith('/poll') && arrivals<2){
        if(++arrivals===2) release();
        await barrier;
      }
      if(mode==='busyLost' && req.url.endsWith('/decide')) res.code(503);
      if(req.url.endsWith('/poll') && replay){
        res.code(200);
        return replay;
      }
      if(mode==='mismatch' && req.url.endsWith('/decide') && res.statusCode===200)
        return JSON.stringify({...JSON.parse(String(data)),reservation:randomUUID()});
      return data;
    });
    const secret=randomBytes(32).toString('hex');
    const planner=loopbackPlanner(app,{owner:peer.owner,device:peer.device,boot:peer.boot},secret,1800,pinLabPermit(c));
    const port=Number(new URL(await app.listen({host:'127.0.0.1',port:0})).port);
    const journal=path+'.worker';
    let worker=new Database(journal);
    initLabWorker(worker);
    sub.after(async()=>{await app.close();worker.close();c.close();});
    const {revision}=telegramDrafts(c,true).begin('11','Запиши маркер');
    const pending=runPlannerJob(c,'11',revision,'Europe/Moscow','',planner);
    let calls=0,reserves=0,committed=false;
    let witnessed=false;
    const once=(connection=worker)=>pollOnce(connection,{...peer,port,ca,...client,secret,
      reserve(offer){
        reserves++;
        replay=JSON.stringify(offer);
        const check=new Database(journal,{readonly:true});
        witnessed=!!check.prepare('SELECT 1 FROM lab_attempts WHERE job=? AND epoch=? AND reservation IS NULL AND busy=0')
          .get(offer.job,offer.epoch);
        check.close();
        if(mode==='beforeReserve') throw Error('before synthetic effect');
        const reservation=randomUUID();
        if(mode==='afterReserve') throw Error('lost synthetic reservation response');
        return (mode==='busy'||mode==='busyLost') && reserves===1?'busy':reservation;
      },
      infer(text){
        calls++;
        const observer=new Database(journal,{readonly:true});
        committed=observer.prepare('SELECT started FROM lab_attempts ORDER BY epoch DESC').pluck().get()===1 && text.includes('маркер');
        observer.close();
        if(mode==='lost') throw Error('simulated crash before result');
        return JSON.stringify({decision:{action:'draft',classification:{title:'План',kind:'note',confidence:1}}});
      }
    });
    if(mode==='ok'){
      const rival=new Database(journal);
      try {
        assert.deepEqual((await Promise.all([once(),once(rival)])).sort(),['refused','submitted']);
      } finally { rival.close(); }
    } else assert.equal(await once(),mode==='busy'?'busy':'unknown');
    assert.ok(witnessed && replay && !replay.includes('маркер'));
    const outcome=await pending;
    if(mode==='ok') assert.equal(outcome,'pending');
    if(mode.startsWith('busy')) assert.equal(outcome,'deferred');
    if(mode==='mismatch'||mode==='lost') assert.equal(outcome,'unknown');
    worker.close();worker=new Database(journal);
    assert.equal(await once(),'refused');
    assert.equal(reserves,1);
    const old=JSON.parse(replay);
    if(mode==='busy'){
      replay=undefined;
      const future=Date.now()+36000;
      const clock=sub.mock.method(Date,'now',()=>future);
      try {
        const retry=runPlannerJob(c,'11',revision,'Europe/Moscow','',planner);
        assert.equal(await once(),'submitted');
        assert.equal(await retry,'pending');
        assert.equal(reserves,2);
        assert.ok(JSON.parse(replay!).epoch>old.epoch);
      } finally { clock.mock.restore(); }
    }
    replay=JSON.stringify({...old,epoch:old.epoch+2,nonce:randomUUID(),lease:randomUUID()});
    assert.equal(await once(),'refused');
    assert.equal(reserves,mode==='busy'?2:1);
    assert.equal(calls,['ok','busy','lost'].includes(mode)?1:0);
    assert.equal(committed,calls===1);
  });
});

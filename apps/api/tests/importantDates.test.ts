import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { importantDates, importantDateSchema } from '../src/importantDates.js';

const birthday = {title:'День рождения',month:1,day:1,timeZone:'Asia/Ho_Chi_Minh'};
const done = {status:'done'} as const;

test('personal dates validate calendar, zone and owner', t => {
  const db = new Database(':memory:');
  t.after(()=>db.close());
  db.exec(importantDateSchema);
  const mine = importantDates(db,'11');
  const other = importantDates(db,'22');
  for (const invalid of [{month:4,day:31},{month:2,day:30},{month:0},{day:1.5},
    {title:'  '},{timeZone:'Mars/Home'},{timeZone:'+05:00'},{data_policy:'cloud-eligible'}])
    assert.throws(()=>mine.create({...birthday,...invalid}));
  const event = mine.create({...birthday,month:2,day:29});
  assert.equal(mine.occurrence(event.id,2100),undefined);
  assert.equal(mine.prepare(event.id,1,2100,0,done),false);
  assert.equal(mine.occurrence(event.id,2104)?.date,'2104-02-29');
  assert.equal(other.get(event.id),undefined);
  assert.equal(other.edit(event.id,1,birthday),undefined);
  assert.equal(other.prepare(event.id,1,2104,0,done),false);
  assert.equal(other.occurrence(event.id,2104),undefined);
  assert.equal(mine.occurrence(event.id,2104)?.status,'open');
  assert.throws(()=>mine.edit(event.id,1,{...birthday,day:32}));
  assert.deepEqual(mine.get(event.id),event);
  assert.throws(()=>db.exec("UPDATE important_dates SET data_policy='cloud-eligible'"));
});

test('migrate a v15 copy, preserve reminders and isolate annual preparation across edits and restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'annual-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  process.env.DB_PATH=join(dir,'source.db');
  const source=await import('../src/db.js');
  const entry=source.addEntry('11','Старое напоминание');
  source.db.prepare(`INSERT INTO reminders(entry_id,owner_id,chat_id,due_at,time_zone,status,next_attempt_at)
    VALUES (?,'11',11,100,'UTC','pending',100)`).run(entry.id);
  const snapshot=(db:Database.Database)=>['entries','reminders','ai_scope'].map(table=>db.prepare('SELECT * FROM '+table).all());
  const before=snapshot(source.db);
  const copy=join(dir,'copy.db');
  await source.db.backup(copy);
  source.closeDb();
  const old=new Database(copy);
  old.exec('DROP TABLE date_preparations; DROP TABLE important_dates; DELETE FROM schema_migrations WHERE version=16');
  old.close();
  process.env.DB_PATH=copy;
  const open=async(tag:string)=>await import('../src/db.js?'+tag) as typeof source;
  const migrated=await open('migrate');
  const dates=importantDates(migrated.db,'11');
  const {id}=dates.create(birthday);
  const untilMs=Date.parse('2099-01-01T16:59:00Z');
  assert.equal(dates.prepare(id,1,2099,0,{status:'deferred',untilMs:untilMs+60000}),false);
  assert.equal(dates.prepare(id,1,2099,0,{status:'deferred',untilMs}),true);
  assert.equal(dates.prepare(id,1,2098,0,done),true);
  assert.equal(dates.prepare(id,1,2098,1,done),false);
  assert.equal(dates.edit(id,1,{...birthday,title:'Праздник'})?.revision,2);
  migrated.closeDb();
  const again=await open('reopen');
  t.after(()=>again.closeDb());
  const rows=importantDates(again.db,'11');
  assert.equal(rows.occurrence(id,2098)?.status,'done');
  assert.equal(rows.occurrence(id,2099)?.untilMs,untilMs);
  assert.equal(rows.occurrence(id,2100)?.status,'open');
  assert.equal(rows.edit(id,1,birthday),undefined);
  assert.equal(rows.prepare(id,1,2099,1,done),false);
  assert.equal(rows.prepare(id,2,2099,1,done),true);
  assert.equal(rows.edit(id,2,{...birthday,day:2})?.schedule,2);
  assert.equal(rows.edit(id,3,birthday)?.schedule,3);
  assert.equal(rows.occurrence(id,2099)?.status,'open');
  assert.equal(rows.edit(id,4,{...birthday,timeZone:'UTC'})?.schedule,4);
  assert.deepEqual(snapshot(again.db),before);
});

test('stale preparation actions cannot overwrite a newer deferral across connections', t=>{
  const dir=mkdtempSync(join(tmpdir(),'annual-race-'));
  const a=new Database(join(dir,'dates.db'));
  const b=new Database(join(dir,'dates.db'));
  t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true});});
  a.exec(importantDateSchema);
  const first=importantDates(a,'11'), second=importantDates(b,'11');
  const e=first.create({...birthday,month:12,day:31,timeZone:'UTC'});
  const before=first.occurrence(e.id,2099)!;
  assert.equal(before.preparationRevision,0);
  const now=Date.parse('2099-12-20T12:00Z');
  assert.equal(second.prepare(e.id,e.revision,2099,0,{status:'deferred',untilMs:now+3600000}),true);
  assert.equal(first.prepare(e.id,e.revision,2099,before.preparationRevision,{status:'deferred',untilMs:now}),false);
  assert.equal(first.prepare(e.id,e.revision,2099,before.preparationRevision,done),false);
  assert.equal(first.occurrence(e.id,2099)?.untilMs,now+3600000);
  assert.equal(first.occurrence(e.id,2099)?.preparationRevision,1);
  assert.equal(first.prepare(e.id,e.revision,2099,1,done),true);
  assert.equal(second.occurrence(e.id,2099)?.preparationRevision,2);
  assert.equal(second.occurrence(e.id,2099)?.status,'done');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('local proposal CAS, owner context and existing one-time confirmations', async t => {
  const dir = mkdtempSync(join(tmpdir(),'preview-'));
  const file = join(dir,'db');
  Object.assign(process.env,{DB_PATH:file,AI_CLOUD_OWNER_ID:'11',AI_PROVIDER_POLICY:'auto',TELEGRAM_ALLOWED_USER_IDS:'11'});
  const {db,addEntry,closeDb} = await import('../src/db.js');
  const {configurePolicy} = await import('../src/dataPolicy.js');
  const {telegramDrafts,prepareLocalPreview} = await import('../src/telegramDrafts.js');
  const other = new Database(file);
  configurePolicy(other);
  t.after(()=>{if(other.open) other.close(); closeDb(); rmSync(dir,{recursive:true,force:true});});
  const drafts = telegramDrafts(db,true), peer = telegramDrafts(other);
  const owner='11', zone='Europe/Moscow';
  const prepare=(text:string,query='',sentAt=Date.now())=>{
    const {revision}=drafts.begin(owner,text,undefined,sentAt);
    return prepareLocalPreview(db,owner,revision,zone,query);
  };
  const raw=(decision:unknown)=>JSON.stringify({decision});
  const note=raw({action:'draft',classification:{title:'Ремонт',kind:'note',confidence:1}});
  const scalar=(sql:string)=>db.prepare(sql).pluck().get();
  assert.equal(prepareLocalPreview(db,'22',drafts.begin('22','test').revision,zone),undefined);
  assert.equal(prepareLocalPreview(db,owner,peer.begin(owner,'public').revision,zone),undefined);
  assert.equal(prepare('test','',Date.now()-960000),undefined);
  const first=prepare('Запиши ремонт')!;
  assert.equal(first.preview('bad'),undefined);
  assert.equal(first.preview(raw({action:'create_category',name:'Дом',execute:true})),undefined);
  const stale=first.preview(note)!;
  peer.begin(owner,'new');
  assert.equal(stale.install(1),false);
  const pending=prepare('Запиши ремонт')!;
  const a=pending.preview(note)!, b=pending.preview(note)!;
  assert.equal(drafts.confirm(owner,a.revision),undefined);
  assert.equal(a.install(0),false);
  assert.ok(a.install(2));
  assert.equal(b.install(3),false);
  assert.equal(peer.attach(owner,a.revision,4),false);
  assert.equal(peer.update(owner,a.revision,a.state),false);
  assert.equal(scalar('SELECT count(*) FROM entries'),0);
  assert.equal(peer.confirm('22',a.revision),undefined);
  // Hold a stale WAL snapshot while the competing connection wins.
  const entry=db.transaction(()=>{
    assert.equal(drafts.get(owner)?.revision,a.revision);
    const winner=peer.confirm(owner,a.revision)!;
    assert.ok(winner);
    assert.throws(()=>drafts.confirm(owner,a.revision),{code:'SQLITE_BUSY_SNAPSHOT'});
    return winner;
  })();
  assert.equal(drafts.confirm(owner,a.revision),undefined);
  assert.equal(scalar('SELECT data_policy FROM entries'),'local-only');
  const cat=prepare('Создай категорию Дом')!.preview(raw({action:'create_category',name:'Дом'}))!;
  assert.ok(cat.install(4));
  assert.equal(scalar('SELECT count(*) FROM categories'),0);
  assert.ok(drafts.confirmAction(owner,cat.revision));
  assert.equal(scalar('SELECT data_policy FROM categories'),'local-only');

  const foreign=addEntry('22','ремонт чужой');
  const status=(entryId:string)=>raw({action:'update_entry',entryId,status:'archived'});
  const plan=()=>prepare('Архивируй ремонт','ремонт')!;
  assert.ok(!plan().prompt.includes(foreign.id));
  assert.equal(plan().preview(status(foreign.id)),undefined);
  const action=()=>plan().preview(status(entry.id))!;
  const before=action();
  addEntry(owner,'Смена контекста');
  assert.equal(before.install(5),false);
  const changed=action();
  assert.ok(changed.install(6));
  other.prepare("UPDATE entries SET title='Ремонт новый' WHERE id=?").run(entry.id);
  assert.equal(peer.confirmAction(owner,changed.revision),undefined);
  const valid=action();
  assert.ok(valid.install(7));
  assert.ok(peer.confirmAction(owner,valid.revision));
  assert.equal(db.prepare('SELECT status FROM entries WHERE id=?').pluck().get(entry.id),'archived');
  assert.equal(drafts.confirmAction(owner,valid.revision),undefined);
  const reminder=prepare('Напомни завтра в 13:00 забрать заказ')!.preview(
    raw({action:'reminder',title:'Забрать заказ',when:'завтра в 13:00'}))!;
  assert.ok(reminder.install(8));
  assert.equal(peer.confirmReminder(owner,reminder.revision,22),undefined);
  assert.equal(scalar('SELECT count(*) FROM reminders'),0);
  assert.equal(peer.confirmReminder(owner,reminder.revision,11)?.expired,false);
  other.close();
  const reopened=new Database(file);
  configurePolicy(reopened);
  try { assert.equal(telegramDrafts(reopened).confirmReminder(owner,reminder.revision,11),undefined); }
  finally { reopened.close(); }
  assert.equal(scalar('SELECT count(*) FROM reminders'),1);
  assert.equal(scalar('SELECT data_policy FROM reminders'),'local-only');
});

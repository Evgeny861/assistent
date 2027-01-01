import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configurePolicy, migratePolicy, pinPolicy } from '../src/dataPolicy.js';
import { classifyEntry, classifyNote } from '../src/classifier.js';
import { planConversation } from '../src/conversation.js';

test('migration preserves legacy content, denies every unknown dependency', () => {
  const db = new Database(':memory:');
  const tables = ['entries','categories','reminders','telegram_drafts','telegram_search_results'];
  tables.forEach((table,i) => db.exec(`CREATE TABLE ${table}(owner_id TEXT,content TEXT);
    INSERT INTO ${table} VALUES ('${i}','legacy')`));
  db.transaction(() => migratePolicy(db))();
  configurePolicy(db);
  tables.forEach((table,i) => {
    process.env.AI_CLOUD_OWNER_ID = String(i);
    assert.deepEqual(db.prepare(`SELECT content,data_policy FROM ${table}`).get(),
      { content: 'legacy', data_policy: 'local-only' });
    assert.throws(() => db.exec(`UPDATE ${table} SET data_policy='cloud-eligible'`));
    db.exec(`DELETE FROM ${table}`);
    assert.equal(pinPolicy(db,String(i)).permitted!(), false);
  });
  db.close();
});

test('real captures, worker and planner isolate private rows across edits and reopen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  process.env.DB_PATH = join(dir,'test.db');
  process.env.GEMINI_API_KEY = 'synthetic';
  process.env.AI_CLOUD_OWNER_ID = '11';
  process.env.AI_PROVIDER_POLICY = 'auto';
  const { db, addEntry, closeDb } = await import('../src/db.js');
  t.after(() => { closeDb(); rmSync(dir, {recursive:true,force:true}); });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_, init?: RequestInit) => {
    calls.push(String(init?.body));
    return Response.json({ candidates:[{content:{parts:[{text:JSON.stringify({
      title:'Проверка', kind:'note', confidence:1,
    })}]}}] });
  });
  const policy = db.prepare('SELECT data_policy FROM entries WHERE id=?').pluck();
  const a = addEntry('11','public');
  const b = addEntry('22','other-private');
  assert.equal(policy.get(a.id),'cloud-eligible');
  assert.equal(policy.get(b.id),'local-only');
  assert.equal(await classifyEntry({...a, original_text:b.original_text},db),'skipped');
  await classifyEntry(b,db);
  await classifyNote('no evidence',[]);
  assert.equal(calls.length,0);
  assert.equal(await classifyEntry(a,db),'done');
  assert.equal(calls.length,1);
  assert.doesNotMatch(calls[0],/other-private/);
  const pinned = pinPolicy(db,'11',{}, {entry:a.id});
  assert.equal(pinned.permitted!(),true);
  db.prepare("INSERT INTO categories(id,owner_id,name,normalized_name,created_at) VALUES ('x','11','legacy-category','legacy-category','now')").run();
  assert.equal(pinned.permitted!(),false);
  const before = pinPolicy(db,'11',{}, {entry:a.id});
  const privateEntry = addEntry('11','private',db,undefined,true);
  assert.equal(policy.get(privateEntry.id),'local-only');
  await classifyEntry(privateEntry,db);
  assert.equal(calls.length,1);
  db.prepare('DELETE FROM entries WHERE id=?').run(privateEntry.id);
  assert.equal(before.permitted!(),false);

  const state = {originalText:'secret',turns:[{text:'secret'}]};
  await planConversation(state,['private-category'],'UTC',[],[],pinPolicy(db,'11'));
  assert.equal(calls.length,1);
  const { telegramDrafts } = await import('../src/telegramDrafts.js');
  const drafts = telegramDrafts(db);
  const d = drafts.begin('11','mixed');
  d.state.replyContext = 'private-quote';
  d.state.source = 'rules';
  d.state.turns[0].decision = {action:'draft',classification:{title:'derived',project:'derived-category',kind:'note',confidence:1,tags:[]}};
  drafts.update('11',d.revision,d.state);
  const route = pinPolicy(db,'11',{}, {revision:d.revision});
  assert.equal(route.permitted!(),false);
  await planConversation(d.state,[],'UTC',[],[],route);
  const derived = drafts.confirm('11',d.revision)!;
  assert.equal(policy.get(derived.id),'local-only');
  assert.equal(db.prepare("SELECT data_policy FROM categories WHERE name='derived-category'").pluck().get(),'local-only');
  assert.equal(drafts.confirm('11',d.revision),undefined);
  const pending = addEntry('11','second');
  assert.equal(policy.get(pending.id),'cloud-eligible');
  process.env.AI_CLOUD_OWNER_ID = '33';
  const c = addEntry('33','before');
  process.env.AI_PROVIDER_POLICY = 'local-only';
  db.prepare('UPDATE entries SET title=? WHERE id=?').run('private edit',c.id);
  assert.equal(policy.get(c.id),'local-only');
  process.env.AI_PROVIDER_POLICY = 'auto';
  closeDb();
  const reopened = new Database(process.env.DB_PATH);
  configurePolicy(reopened);
  try {
    process.env.AI_CLOUD_OWNER_ID = '11';
    assert.equal(await classifyEntry(pending,reopened),'done');
    assert.equal(calls.length,2);
    assert.match(calls[1],/second/);
    assert.doesNotMatch(calls.join(''),/private|mixed|derived|legacy-category/);
    assert.equal(pinPolicy(reopened,'11',{}, {entry:derived.id}).permitted!(),false);
    assert.equal(pinPolicy(reopened,'11',{}, {entry:b.id}).permitted!(),false);
    const third = addEntry('11','third',reopened);
    const mixed = addEntry('11','private-other',reopened,undefined,true);
    await classifyEntry(third,reopened);
    assert.equal(calls.length,3);
    assert.doesNotMatch(calls[2],/private|derived|legacy-category/);
    const current = pinPolicy(reopened,'11',{}, {entry:third.id});
    assert.equal(current.permitted!(),true);
    reopened.prepare('DELETE FROM entries WHERE id=?').run(mixed.id);
    assert.equal(current.permitted!(),false);
    for (const owner of ['11','22','33']) {
      process.env.AI_CLOUD_OWNER_ID = owner;
      assert.equal(pinPolicy(reopened,owner).permitted!(),false);
    }
  } finally { reopened.close(); }
});

test('revocation while Gemini backs off stops retry', async t => {
  process.env.GEMINI_API_KEY = 'synthetic';
  let permitted = true;
  const calls = t.mock.method(globalThis, 'fetch', async () => {
    permitted = false;
    return new Response(null,{status:429});
  });
  await classifyNote('test',[],{permitted:()=>permitted});
  assert.equal(calls.mock.callCount(),1);
});

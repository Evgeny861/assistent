// Called via node -e at app root. Only the synthetic v11 fixture enters on stdin.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {accessSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import Database from 'better-sqlite3';

const tmp=mkdtempSync('/tmp/recall-probe-');
const source=tmp+'/source.db', backup=tmp+'/snapshot.db', copy=tmp+'/copy.db';
function check(path,version) {
  const db=new Database(path,{readonly:true});
  try {
    assert.deepEqual(db.pragma('integrity_check'),[{integrity_check:'ok'}]);
    assert.deepEqual(db.pragma('foreign_key_check'),[]);
    assert.deepEqual(db.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all(),
      Array.from({length:version},(_,i)=>i+1));
    const count=condition=>db.prepare('SELECT count(*) FROM '+condition).pluck().get();
    assert.equal(count("entries WHERE id='fixture' AND owner_id='11' AND original_text='sample'"),1);
    assert.equal(count("reminders WHERE entry_id='fixture' AND status='pending' AND due_at=2000000000000"),1);
    assert.equal(count('tg_updates WHERE update_id=42'),1);
    if (version===19) {
      assert.equal(count("entries WHERE data_policy='local-only'"),1);
      assert.equal(count("agent_conversation_log WHERE id='old' AND cloud_generation IS NULL"),1);
      assert.equal(count('dialog_settings'),0);
      assert.equal(count('local_jobs'),0);
    }
  } finally { db.close(); }
}
try {
  accessSync('apps/web/dist/index.html');
  accessSync('apps/api/dist/index.js');
  writeFileSync(source,readFileSync(0),{flag:'wx'});
  check(source,11);
  const cli=(...args)=>execFileSync(process.execPath,['apps/api/backup.mjs',...args],{stdio:'inherit'});
  cli('backup',source,backup);
  check(backup,11);
  cli('restore',backup,copy);
  check(copy,11);
  for (let i=0;i<2;i++) {
    execFileSync(process.execPath,['--input-type=module','-e',
      "import {closeDb} from './apps/api/dist/db.js'; closeDb()"],
      {env:{DB_PATH:copy,AI_PROVIDER_POLICY:'local-only'},stdio:'inherit'});
    check(copy,19);
  }
  check(source,11);
  check(backup,11);
  console.log('synthetic v11 backup/restore -> v19 + reopen OK, services not started');
} finally { rmSync(tmp,{recursive:true,force:true}); }

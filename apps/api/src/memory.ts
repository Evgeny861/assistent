import type { Database } from 'better-sqlite3';
import { isTelegramUserAllowed } from './auth.js';

function supportsIndex(db:Database) {
  const [major,minor]=String(db.prepare('SELECT sqlite_version()').pluck().get()).split('.').map(Number);
  return (major>3 || major===3 && minor>=43) &&
    !!db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get();
}

// Called only by the migration transaction. Stable integer keys survive VACUUM.
// Contentless FTS stores tokens, not a second retrievable transcript.
export function migrateMemory(db:Database) {
  if(!supportsIndex(db)) return;
  db.exec(`
    CREATE TABLE memory_keys(n INTEGER PRIMARY KEY, entry_id TEXT NOT NULL UNIQUE);
    CREATE VIRTUAL TABLE memory_fts USING fts5(title, body, category,
      content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');
    CREATE VIEW memory_source AS
      SELECT k.n,e.id,e.title,e.original_text AS body,c.name AS category,e.category_id
      FROM entries e JOIN memory_keys k ON k.entry_id=e.id
      LEFT JOIN categories c ON c.id=e.category_id AND c.owner_id=e.owner_id;
    INSERT INTO memory_keys(entry_id) SELECT id FROM entries;
    INSERT INTO memory_fts(rowid,title,body,category) SELECT n,title,body,category FROM memory_source;
    CREATE TRIGGER memory_add AFTER INSERT ON entries BEGIN
      INSERT INTO memory_keys(entry_id) VALUES(NEW.id);
      INSERT INTO memory_fts(rowid,title,body,category)
        SELECT n,title,body,category FROM memory_source WHERE id=NEW.id;
    END;
    CREATE TRIGGER memory_remove AFTER DELETE ON entries BEGIN
      DELETE FROM memory_fts WHERE rowid=(SELECT n FROM memory_keys WHERE entry_id=OLD.id);
      DELETE FROM memory_keys WHERE entry_id=OLD.id;
    END;
    CREATE TRIGGER memory_edit AFTER UPDATE OF id,title,original_text,category_id ON entries BEGIN
      DELETE FROM memory_fts WHERE rowid=(SELECT n FROM memory_keys WHERE entry_id=OLD.id);
      UPDATE memory_keys SET entry_id=NEW.id WHERE entry_id=OLD.id;
      INSERT INTO memory_fts(rowid,title,body,category)
        SELECT n,title,body,category FROM memory_source WHERE id=NEW.id;
    END;
    CREATE TRIGGER memory_rename AFTER UPDATE OF name ON categories BEGIN
      DELETE FROM memory_fts WHERE rowid IN (SELECT n FROM memory_source WHERE category_id=NEW.id);
      INSERT INTO memory_fts(rowid,title,body,category)
        SELECT n,title,body,category FROM memory_source WHERE category_id=NEW.id;
    END;
  `);
}

type Hit = {id:string; revision:string; title:string; category:string|null; snippet:string;
  policy:'local-only'|'cloud-eligible'; source:'entries'};
// Resolve current policy and category in the same snapshot as the matches.
const fields=`SELECT e.id,e.updated_at revision,e.title,
  substr(c.name,1,100) category,e.original_text body,
  CASE WHEN e.data_policy='cloud-eligible' AND (e.category_id IS NULL OR c.data_policy='cloud-eligible')
    AND ai_policy(e.owner_id)='cloud-eligible' THEN 'cloud-eligible' ELSE 'local-only' END policy
  FROM entries e LEFT JOIN categories c ON c.id=e.category_id AND c.owner_id=e.owner_id`;
const scope=` WHERE e.owner_id=@owner AND (e.category_id IS NULL OR c.id IS NOT NULL)
  AND (@cloud=0 OR (e.data_policy='cloud-eligible' AND ai_policy(e.owner_id)='cloud-eligible'
    AND (e.category_id IS NULL OR c.data_policy='cloud-eligible')))`;
const order=' ORDER BY e.updated_at DESC,e.id ASC';
// unicode61 cannot exclude matches in arbitrary Unicode. Keep all rows
// outside its proven subset in the same scoped, ordered candidate stream.
// GLOB stops at NUL, so check that separately. EXISTS avoids duplicate hits.
const indexed=fields+scope+` AND (
  EXISTS (SELECT 1 FROM memory_keys k JOIN memory_fts ON memory_fts.rowid=k.n
          WHERE k.entry_id=e.id AND memory_fts MATCH @match)
  OR e.title GLOB @other OR e.original_text GLOB @other OR c.name GLOB @other
  OR instr(e.title,char(0)) OR instr(e.original_text,char(0)) OR instr(c.name,char(0))
)`+order;
const scan=fields+scope+order;
function* words(s:string) {
  for(const match of s.normalize('NFC').matchAll(/[\p{L}\p{N}]+/gu)) yield match[0].toLowerCase();
}

// Internal read only. Owner must come from authenticated server state.
// No global term frequencies, scores, offsets, corpus counts or implicit provider call.
export function searchMemory(db:Database,owner:string,query:string,mode:'local'|'cloud') {
  if(db.inTransaction || typeof owner!=='string' || !/^[1-9]\d{0,18}$/.test(owner) || !isTelegramUserAllowed(owner) ||
     (mode!=='local' && mode!=='cloud') || typeof query!=='string' || query.length>180) return;
  const terms=[...new Set(words(query))];
  if(!terms.length || terms.length>8 || terms.some(t=>t.length>48)) return;
  return db.transaction(()=>{
    const epoch=db.prepare('SELECT epoch FROM ai_scope WHERE owner_id=?').pluck().get(owner);
    const fts=terms.every(t=>/^[a-zа-яё0-9]+$/u.test(t)) && supportsIndex(db) && !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts'").get();
    const params={owner,cloud:Number(mode==='cloud')};
    const rows=fts ? db.prepare(indexed).iterate({...params,other:'*[^ -~А-Яа-яЁё]*',match:terms.map(t=>'"'+t+'"').join(' AND ')})
      : db.prepare(scan).iterate(params);
    const hits:Hit[]=[];
    for(const item of rows){
      const {body,...row}=item as Omit<Hit,'snippet'|'source'> & {body:string};
      const pending=new Set(terms);
      for(const part of [row.title,row.category,body]){
        if(!part) continue;
        for(const token of words(part)){
          pending.delete(token);
          if(!pending.size) break;
        }
        if(!pending.size) break;
      }
      if(pending.size) continue;
      const normalized=body.normalize('NFC');
      const offset=normalized.toLowerCase().indexOf(terms[0]);
      const start=Math.max(0,offset-48);
      const snippet=normalized.slice(start,start+200).replace(/\s+/gu,' ').trim().replace(/[\uD800-\uDFFF]/gu,"�");
      hits.push({...row,title:Array.from(row.title).slice(0,120).join(""),source:'entries',snippet});
      if(hits.length===8) break;
    }
    if(hits.length && !Number.isSafeInteger(epoch)) return;
    return {engine:fts?'fts5':'scan',hits,
      current:()=>db.open && !db.inTransaction && isTelegramUserAllowed(owner) &&
        db.prepare('SELECT epoch FROM ai_scope WHERE owner_id=?').pluck().get(owner)===epoch &&
        (mode==='local' || db.prepare('SELECT ai_policy(?)').pluck().get(owner)==='cloud-eligible')};
  })();
}

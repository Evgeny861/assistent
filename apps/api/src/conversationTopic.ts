import type { Database } from 'better-sqlite3';
import { isTelegramUserAllowed } from './auth.js';

export type LocalGrant = { owner:string; generation:number; policy:'local-only' };
type Topic = { revision:number; boundary:number; through:number; generation:number|null; summary:string|null };

export const topicSchema = `
  CREATE TABLE conversation_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, event TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE INDEX conversation_order ON conversation_events(owner,seq);
  INSERT INTO conversation_events(owner,event)
    SELECT owner_id,id FROM agent_conversation_log ORDER BY created_at,id;
  CREATE TABLE conversation_topics (
    owner TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0,
    boundary INTEGER NOT NULL DEFAULT 0, through INTEGER NOT NULL DEFAULT 0,
    generation INTEGER, summary TEXT,
    data_policy TEXT NOT NULL DEFAULT 'local-only' CHECK(data_policy='local-only'),
    CHECK(through>=boundary AND ((summary IS NULL AND generation IS NULL AND through=boundary)
      OR (summary IS NOT NULL AND generation IS NOT NULL AND through>boundary
          AND length(CAST(summary AS BLOB)) BETWEEN 1 AND 1600)))
  ) STRICT;
  CREATE TRIGGER conversation_identity BEFORE UPDATE ON agent_conversation_log
    WHEN OLD.owner_id IS NOT NEW.owner_id OR OLD.id IS NOT NEW.id
    BEGIN SELECT RAISE(ABORT,'Immutable conversation identity'); END;
  CREATE TRIGGER conversation_insert BEFORE INSERT ON agent_conversation_log BEGIN
    SELECT RAISE(ABORT,'Reused conversation event') WHERE EXISTS
      (SELECT 1 FROM conversation_events WHERE event=NEW.id);
    INSERT INTO conversation_events(owner,event) VALUES(NEW.owner_id,NEW.id);
  END;
  ${['UPDATE','DELETE'].map(op=>`
    CREATE TRIGGER conversation_invalidate_${op} AFTER ${op} ON agent_conversation_log BEGIN
      INSERT INTO conversation_topics(owner,revision) VALUES(OLD.owner_id,1)
        ON CONFLICT(owner) DO UPDATE SET revision=revision+1,summary=NULL,generation=NULL,through=boundary;
    END;`).join('')}
`;

export function readTopic(db:Database,owner:string):Topic {
  return (db.prepare('SELECT revision,boundary,through,generation,summary FROM conversation_topics WHERE owner=?')
    .get(owner) as Topic | undefined) ?? {revision:0,boundary:0,through:0,generation:null,summary:null};
}

type Event = {seq:number; id:string; direction:string; message:string};

// A handle pins a single owner, grant and revision. All writes consume that revision.
export function prepareTopic(db:Database, authorize:()=>LocalGrant|undefined) {
  try {
    if (!db.open || db.inTransaction) return;
    const grant=authorize();
    if (grant?.policy!=='local-only') return;
    const {owner,generation}=grant;
    if (typeof owner!=='string' || !/^[1-9]\d{0,18}$/.test(owner) || !isTelegramUserAllowed(owner) ||
        !Number.isSafeInteger(generation) || generation<0) return;
    const latest=()=>db.prepare('SELECT coalesce(max(seq),0) FROM conversation_events WHERE owner=?').pluck().get(owner) as number;
    // Capture the proposed topic cutoff with its revision in one snapshot.
    // A late reset must not hide another reply appended after the request.
    const {revision,head}=db.transaction(()=>({revision:readTopic(db,owner).revision,head:latest()}))();
    if (!Number.isSafeInteger(head) || head<0) return;
    const valid=()=>{
      const live=authorize();
      return db.open && isTelegramUserAllowed(owner) &&
        live?.owner===owner && live.generation===generation && live.policy==='local-only';
    };
    function batch() {
      const state=readTopic(db,owner);
      if (state.revision!==revision || (state.summary!==null && state.generation!==generation)) return;
      // Keep at least four newer events outside the prefix. Never include context_message.
      const events=db.prepare(`SELECT seq,id,direction,message FROM conversation_events e
        JOIN agent_conversation_log l ON l.id=e.event AND l.owner_id=e.owner
        WHERE e.owner=? AND seq>? AND direction IN ('user','assistant')
          AND length(CAST(message AS BLOB)) BETWEEN 1 AND 16384 AND instr(message,char(0))=0 AND trim(message)<>''
        ORDER BY seq LIMIT 12`).all(owner,state.through) as Event[];
      const older=events.slice(0,-4);
      if (!older.length || older.some(e=>!e.message.trim() || !/^[a-f0-9-]{36}$/i.test(e.id))) return;
      return {policy:'local-only' as const, untrusted:{previous:state.summary,events:older}};
    }
    function write(mode:'save'|'reset'|'revoke', text?:string, expected?:string) {
      try {
        if (!db.open || db.inTransaction) return false;
        return db.transaction(()=>{
          if (!valid()) return false;
          const current=readTopic(db,owner);
          if (current.revision!==revision) return false;
          let boundary=current.boundary, through=boundary;
          if (mode==='save') {
            const source=batch();
            if (!source || JSON.stringify(source)!==expected) return false;
            through=source.untrusted.events.at(-1)!.seq;
          }
          if (mode==='reset') {
            if (latest()!==head) return false;
            through=boundary=head;
          }
          db.prepare('INSERT OR IGNORE INTO conversation_topics(owner) VALUES(?)').run(owner);
          return db.prepare(`UPDATE conversation_topics SET revision=revision+1,boundary=?,through=?,generation=?,summary=?
            WHERE owner=? AND revision=?`).run(boundary,through,text ? generation : null,text ?? null,owner,revision).changes===1;
        }).immediate();
      } catch { return false; }
    }
    return {
      revision,
      newTopic:()=>write('reset'),
      revokeSummary:()=>write('revoke'),
      source() {
        try {
          if (!db.open || db.inTransaction) return;
          const data=db.transaction(()=>valid() ? batch() : undefined)();
          if (!data) return;
          const expected=JSON.stringify(data);
          return {data,save:(text:string)=>typeof text==='string' && !!text.trim() &&
            Buffer.byteLength(text)<=1600 && !/[\u0000-\u001f\uD800-\uDFFF]/u.test(text) &&
            write('save',text,expected)};
        } catch { return; }
      },
    };
  } catch { return; }
}

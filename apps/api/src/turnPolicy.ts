import type { Database } from 'better-sqlite3';
import { z } from 'zod';
import { readTopic } from './conversationTopic.js';

export const turnPolicySchema = `
  CREATE TABLE turn_generations (
    owner TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation>0)
  ) STRICT;
  ALTER TABLE agent_conversation_log ADD COLUMN cloud_generation INTEGER DEFAULT NULL
    CHECK(cloud_generation IS NULL OR (typeof(cloud_generation)='integer' AND cloud_generation>0
      AND direction='user' AND context_message IS NULL));
  CREATE TRIGGER turn_no_upgrade BEFORE UPDATE ON agent_conversation_log
    WHEN NEW.cloud_generation IS NOT NULL AND
      (NEW.cloud_generation IS NOT OLD.cloud_generation OR NEW.message IS NOT OLD.message OR
       NEW.created_at IS NOT OLD.created_at)
    BEGIN SELECT RAISE(ABORT,'Immutable authorized turn'); END;
`;

// Server-only. The authenticated caller must attest this exact new, original message.
// C2 rejects reuse of the event UUID even after deletion.
export const directTurn = z.object({
  owner:z.string(), generation:z.number().int().positive().safe(), id:z.string().uuid(), source:z.literal('direct-user'), consent:z.literal('cloud-history'),
  message:z.string().min(1).max(400).refine(s=>!!s.trim() && !/[\u0000-\u001f\uD800-\uDFFF]/u.test(s)),
}).strict();
type Grant = { owner:string; generation:number };

export function turnPolicy(db:Database, authorize:()=>Grant|undefined) {
  function run<T>(write:boolean, fn:(owner:string,generation:number)=>T, revoke=false) {
    if (!db.open || db.inTransaction) return;
    const tx=db.transaction(()=>{
      const grant=authorize();
      if (!grant) return;
      const {owner,generation}=grant;
      if (typeof owner!=='string' || !/^[1-9]\d{0,18}$/.test(owner) ||
          !Number.isSafeInteger(generation) || generation<1) return;
      const current=db.prepare('SELECT generation FROM turn_generations WHERE owner=?').pluck().get(owner) ?? 1;
      if (current!==generation) return;
      if (!revoke && db.prepare(`SELECT ai_policy(?)='cloud-eligible' AND
        NOT EXISTS(SELECT 1 FROM temp.private_derivation WHERE owner_id=?)`).pluck().get(owner,owner)!==1) return;
      return fn(owner,generation);
    });
    try { return write ? tx.immediate() : tx.deferred(); } catch { return; }
  }
  return {
    append(value:z.input<typeof directTurn>) {
      const input=directTurn.safeParse(value);
      if (!input.success) return;
      const {id,message}=input.data;
      return run(true,(owner,generation)=>input.data.owner===owner && input.data.generation===generation && db.prepare(`INSERT INTO agent_conversation_log
        (id,owner_id,direction,message,created_at,cloud_generation) VALUES (?,?,'user',?,?,?)`)
        .run(id,owner,message,new Date().toISOString(),generation).changes===1);
    },
    revoke(id:string) {
      return run(true,(owner,generation)=>db.prepare(`UPDATE agent_conversation_log SET cloud_generation=NULL
        WHERE owner_id=? AND id=? AND cloud_generation=?`).run(owner,id,generation).changes===1,true);
    },
    revokeAll() {
      return run(true,(owner,generation)=>{
        if (!Number.isSafeInteger(generation+1)) return;
        db.prepare(`INSERT INTO turn_generations(owner,generation) VALUES (?,?)
          ON CONFLICT(owner) DO UPDATE SET generation=excluded.generation`).run(owner,generation+1);
        return generation+1;
      },true);
    },
    // Only the contiguous eligible suffix. Tombstones are boundaries too.
    // Never join summaries, quotes, drafts or FTS.
    recent() {
      return run(false,(owner,generation)=>{
        const {boundary}=readTopic(db,owner);
        const rows=db.prepare(`SELECT e.event AS id,CASE WHEN cloud_generation=? AND direction='user'
          AND context_message IS NULL AND length(CAST(message AS BLOB))<=1600 THEN message END AS text
          FROM conversation_events e LEFT JOIN agent_conversation_log l ON e.event=l.id AND e.owner=l.owner_id
          WHERE e.owner=? AND e.seq>? ORDER BY seq DESC LIMIT 4`).all(generation,owner,boundary) as
            {id:string;text:string|null}[];
        const prior:{id:string;text:string}[]=[];
        for (const {id,text} of rows) {
          if (!text || text.length>400 || !z.string().uuid().safeParse(id).success) break;
          prior.unshift({id,text});
        }
        return {owner,generation,untrusted:{prior}};
      });
    },
  };
}

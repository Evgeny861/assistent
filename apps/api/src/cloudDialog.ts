import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { cloudAllowed, type Routing } from './llmProvider.js';
import { z } from 'zod';
import { directTurn } from './turnPolicy.js';

const dialogTurn=directTurn.extend({
  message:z.string().min(1).max(4096).refine(s=>!!s.trim() && !/[\x00-\x09\x0b-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(s)),
});

export function dialogBytes(history:readonly {user:string;assistant:string}[], current:string) {
  return Buffer.byteLength(JSON.stringify({history,current}),'utf8');
}
export const dialogLimit=16*1024;

// Authorization is off unless the opt-in and C3a generation still agree.
// An answer receipt includes the topic revision: even an edit/deletion outside
// the bounded window invalidates later replies derived from the old chain.
export const dialogSchema = `
  CREATE TABLE dialog_settings (
    owner TEXT PRIMARY KEY, generation INTEGER, last_message INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE gemini_replies (
    event TEXT PRIMARY KEY, question TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
    generation INTEGER NOT NULL, topic_revision INTEGER NOT NULL
  ) STRICT;
`;

export function cloudDialog(db: Database, route: Routing = {}) {
  const available = (owner:string) => !route.local && cloudAllowed({...route,
    permitted: () => (!route.permitted || route.permitted()) &&
      db.prepare(`SELECT ai_policy(?)='cloud-eligible' AND NOT EXISTS
        (SELECT 1 FROM temp.private_derivation WHERE owner_id=?)`).pluck().get(owner,owner)===1
  });
  const settings = (owner:string) => db.prepare(`SELECT last_message,
    CASE WHEN s.generation=g.generation THEN s.generation END AS generation
    FROM dialog_settings s LEFT JOIN turn_generations g USING(owner) WHERE owner=?`)
    .get(owner) as {generation:number|null;last_message:number}|undefined;

  // Called inside the same transaction as Telegram update deduplication.
  function change(owner:string, command:string, messageId:number) {
    const old=settings(owner);
    if (command==='chat') return old?.generation ? 'Режим беседы включён.' : 'Режим беседы выключен.';
    const off=command==='chat_off';
    if (!Number.isSafeInteger(messageId) || messageId<1 || (!off && messageId <= (old?.last_message ?? 0)))
      return 'Команда устарела.';
    if (!off && (!available(owner) || (command==='chat_new' && !old?.generation))) return 'Беседа недоступна.';
    const generation=db.prepare(`INSERT INTO turn_generations VALUES (?,2)
      ON CONFLICT(owner) DO UPDATE SET generation=generation+1 RETURNING generation`).pluck().get(owner);
    if (!Number.isSafeInteger(generation)) throw new Error('Invalid generation');
    db.prepare('INSERT OR REPLACE INTO dialog_settings VALUES (?,?,?)').run(owner,off?null:generation,Math.max(messageId,old?.last_message ?? 0));
    return off ? 'Согласие отозвано. История больше не используется в Gemini. Уже переданное это не удаляет.'
      : 'Новая беседа. В Gemini отправляются новые сообщения и до двух последних обменов. Не отправляй секреты и личные данные. /chat_off — отозвать согласие.';
  }

  function start(owner:string, messageId:number, message:string) {
    const setting=settings(owner);
    if (!setting?.generation) return;
    const {generation}=setting;
    const id=randomUUID();
    if (!Number.isSafeInteger(messageId) || messageId<=setting.last_message || !available(owner) ||
        !dialogTurn.safeParse({owner,generation,id,message,source:'direct-user',consent:'cloud-history'}).success)
      return {action:'context-error',message:'Реплика не отправлена. Проверь доступ к Gemini и текст (до 4096 символов).'} as const;
    db.prepare('UPDATE dialog_settings SET last_message=? WHERE owner=?').run(messageId,owner);
    db.prepare(`INSERT INTO agent_conversation_log (id,owner_id,direction,message,created_at,cloud_generation)
      VALUES (?,?,'user',?,?,?)`).run(id,owner,message,new Date().toISOString(),generation);

    function snapshot() {
      if (!available(owner)) return;
      const meta=db.prepare(`SELECT coalesce(t.revision,0) AS revision, coalesce(t.boundary,0) AS boundary,
          coalesce(a.epoch,0) AS epoch FROM dialog_settings s JOIN turn_generations g USING(owner,generation)
          LEFT JOIN conversation_topics t USING(owner) LEFT JOIN ai_scope a ON a.owner_id=s.owner
          WHERE s.owner=? AND s.generation=? AND s.last_message=?`).get(owner,generation,messageId) as
          {revision:number;boundary:number;epoch:number}|undefined;
      if (!meta || !Object.values(meta).every(Number.isSafeInteger)) return;
      const rows=db.prepare(`SELECT e.event, r.question,
          CASE WHEN l.direction='user' AND l.cloud_generation=? AND length(CAST(l.message AS BLOB))<=12288
            THEN l.message END AS user,
          CASE WHEN l.direction='assistant' AND r.event IS NOT NULL AND length(CAST(l.message AS BLOB))<=2400
            THEN l.message END AS assistant
        FROM conversation_events e LEFT JOIN agent_conversation_log l
          ON l.id=e.event AND l.owner_id=e.owner AND l.context_message IS NULL
        LEFT JOIN gemini_replies r ON r.event=e.event AND r.owner=e.owner AND r.generation=? AND r.topic_revision=?
        WHERE e.owner=? AND e.seq>? ORDER BY e.seq DESC LIMIT 5`)
        .all(generation,generation,meta.revision,owner,meta.boundary) as
        {event:string;question:string|null;user:string|null;assistant:string|null}[];
      if (rows[0]?.event!==id || rows[0].user!==message) return;
      const history:{user:string;assistant:string}[]=[];
      for (let i=1;i+1<rows.length;i+=2) {
        const {assistant,question}=rows[i], {user,event}=rows[i+1];
        if (!assistant || !user || question!==event) break;
        if (dialogBytes([{user,assistant},...history],message)>dialogLimit) break;
        history.unshift({user,assistant});
      }
      return {meta,rows,history};
    }
    const initial=snapshot();
    if (!initial) throw new Error('Dialog scope unavailable');
    const pin=JSON.stringify(initial);
    const current=()=>JSON.stringify(snapshot())===pin;
    return {action:'dialog',history:initial.history, permitted:()=>db.transaction(current)(),
      acknowledge:db.transaction((text:string)=>{
        if (!current()) return;
        const event=randomUUID();
        db.prepare(`INSERT INTO agent_conversation_log (id,owner_id,direction,message,created_at)
          VALUES (?,?,'assistant',?,?)`).run(event,owner,text,new Date().toISOString());
        db.prepare('INSERT INTO gemini_replies VALUES (?,?,?,?,?)').run(event,id,owner,generation,initial.meta.revision);
      }).immediate,
    } as const;
  }
  // tg_updates is pruned after 24h. Never re-route an old chat request to
  // the ordinary planner after opt-out or a change of draft.
  function stale(owner:string, messageId:number) {
    const setting=settings(owner);
    return setting && messageId<=setting.last_message;
  }
  return {change,start,stale,enabled:(owner:string)=>Boolean(settings(owner)?.generation)};
}

import type { Database } from 'better-sqlite3';
import { isTelegramUserAllowed } from './auth.js';
import { searchMemory } from './memory.js';

type Grant = { owner: string; generation: number; policy: 'local-only' };
type Turn = { direction: 'user'|'assistant'; text: string };
type LogRow = { id:string; direction:string; message:string; created_at:string };

function recent(db:Database, owner:string, request:string) {
  // Bound transferred rows and avoid decoding oversized or NUL-containing legacy values.
  const rows = db.prepare(`SELECT id,direction,message,created_at FROM agent_conversation_log
    WHERE owner_id=? AND direction IN ('user','assistant')
      AND length(CAST(id AS BLOB))=36 AND length(CAST(created_at AS BLOB))=24
      AND length(CAST(message AS BLOB)) BETWEEN 1 AND 16384 AND instr(message,char(0))=0
    ORDER BY created_at DESC, rowid DESC LIMIT 16`).all(owner) as LogRow[];
  const turns:Turn[]=[];
  for (const row of rows) {
    if (!/^[a-f0-9-]{36}$/i.test(row.id) || !Number.isFinite(Date.parse(row.created_at)) ||
        new Date(row.created_at).toISOString() !== row.created_at) continue;
    const text=row.message.trim();
    if (!text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/u.test(text)) continue;
    // takeText logs the incoming text before planning. Keep earlier repetitions across replies.
    if (!turns.length && row.direction==='user' && text===request) continue;
    if (turns.at(-1)?.direction===row.direction && turns.at(-1)?.text===text) continue;
    if (row.direction==='user' || row.direction==='assistant') turns.push({direction:row.direction,text});
    if (turns.length===4) break;
  }
  return {rows, prior:turns.reverse().map(({direction,text})=>({
    direction,text:text.slice(0,400).replace(/[\uD800-\uDBFF]$/u,''),
  }))};
}

// Server-only: the caller must resolve a live authorization, never accept a grant from chat.
export function prepareLocalContext(db:Database, authorize:()=>Grant|undefined,
  input:{request:string; query:string; newTopic:boolean}) {
  try {
    const {request,query,newTopic}=input;
    if (!db.open || db.inTransaction || typeof request!=='string' || request.length>1600 || !request.trim() ||
        typeof query!=='string' || query.length>180 || !request.includes(query) || typeof newTopic!=='boolean') return;
    const grant=authorize();
    if (!grant || grant.policy!=='local-only') return;
    const {owner,generation}=grant;
    if (typeof owner!=='string' || !/^[1-9]\d{0,18}$/.test(owner) || !isTelegramUserAllowed(owner) ||
        !Number.isSafeInteger(generation) || generation<0) return;

    const epoch=()=>db.prepare('SELECT epoch FROM ai_scope WHERE owner_id=?').pluck().get(owner);
    const initial=epoch();
    if (initial!==undefined && !Number.isSafeInteger(initial)) return;
    const history=()=>newTopic ? {rows:[],prior:[]} : recent(db,owner,request.trim());
    const {rows,prior}=history();
    const memory=query ? searchMemory(db,owner,query,'local') : undefined;
    if (query && !memory) return;
    const data={policy:'local-only' as const, untrusted:{prior,notes:memory?.hits ?? []}};
    const encoded=JSON.stringify(data);
    if (Buffer.byteLength(encoded)>16384) return;

    // Log writes do not advance ai_scope. Recheck the exact window as well as the policy epoch.
    return { read() {
      try {
        const live=authorize();
        if (!db.open || db.inTransaction || live?.policy!=='local-only' || live.owner!==owner ||
            live.generation!==generation || !isTelegramUserAllowed(owner) || (memory && !memory.current())) return;
        return db.transaction(()=>{
          if (epoch()!==initial || JSON.stringify(history().rows)!==JSON.stringify(rows)) return;
          return JSON.parse(encoded) as typeof data;
        })();
      } catch { return; }
    }};
  } catch { return; }
}

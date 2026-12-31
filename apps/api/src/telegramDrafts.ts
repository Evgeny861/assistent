import { isTelegramUserAllowed } from './auth.js';
import { localPlanner } from './localPlanner.js';
import { searchMemory } from './memory.js';
import { deriving } from './dataPolicy.js';
import { bounded } from './aiWorker.js';
import { localJobs, uuid, type Offer, type Issued } from './localJobs.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { findCategory, ensureCategory } from './categories.js';
import { addEntry } from './db.js';
import { AGENT_CONFIRM_TTL_MS, executePlan, logAgentAction } from './agent.js';
import type { ConversationState } from './conversation.js';

type DraftRow = { revision: string; message_id: number | null; state: string };
export type TelegramDraft = { revision: string; messageId: number | null; state: ConversationState };

export function getDecision(draft: TelegramDraft) {
  return draft.state.turns.at(-1)?.decision;
}

export function telegramDrafts(db: Database, privateOnly = false) {
  const select = db.prepare('SELECT revision, message_id, state FROM telegram_drafts WHERE owner_id = ?');
  const replace = db.prepare(`
    INSERT INTO telegram_drafts (owner_id, revision, state, data_policy) VALUES (?, ?, ?, CASE WHEN ? THEN 'local-only' ELSE ai_policy(?) END)
    ON CONFLICT(owner_id) DO UPDATE SET revision = excluded.revision, message_id = NULL, state = excluded.state,
      data_policy = CASE WHEN telegram_drafts.data_policy='local-only' THEN 'local-only' ELSE excluded.data_policy END
  `);
  const update = db.prepare(`UPDATE telegram_drafts SET state = ? WHERE owner_id = ? AND revision = ?
    AND json_type(state,'$.localPreviewEpoch') IS NULL`);
  const attach = db.prepare(`UPDATE telegram_drafts SET message_id = ? WHERE owner_id = ? AND revision = ?
    AND json_type(state,'$.localPreviewEpoch') IS NULL`);
  const remove = db.prepare('DELETE FROM telegram_drafts WHERE owner_id = ? AND revision = ?');
  const claimUpdate = db.prepare('INSERT OR IGNORE INTO tg_updates (update_id, processed_at) VALUES (?, ?)');

  function get(owner: string): TelegramDraft | undefined {
    const row = select.get(owner) as DraftRow | undefined;
    if (row) return { revision: row.revision, messageId: row.message_id, state: JSON.parse(row.state) as ConversationState };
  }

  function begin(owner: string, text: string, previous?: TelegramDraft, sentAt = Date.now()): TelegramDraft {
    const revision = randomUUID();
    const state: ConversationState = {
      originalText: previous?.state.originalText ?? text,
      turns: [...(previous?.state.turns.slice(-5) ?? []), { text, sentAt }],
      replyContext: previous?.state.replyContext,
      replyTelegramMessageId: previous?.state.replyTelegramMessageId,
    };
    db.transaction(() => {
      if (!previous) db.prepare("DELETE FROM telegram_drafts WHERE owner_id=?").run(owner);
      else {
        const current = get(owner);
        if (current?.revision !== previous.revision || JSON.stringify(current.state) !== JSON.stringify(previous.state))
          throw new Error('Stale draft');
      }
      replace.run(owner, revision, JSON.stringify(state), Number(privateOnly), owner);
    })();
    return { revision, state, messageId: null };
  }

  const confirm = db.transaction((owner: string, revision: string, { allowNewCategory = true } = {}) => {
    const draft = get(owner);
    if (draft?.revision !== revision || !draft.state.source || draft.state.reminder) return;
    const decision = getDecision(draft);
    if (decision?.action !== 'draft') return;
    const { project: requested } = decision.classification;
    const existing = requested && (requested.trim().toLowerCase() === 'inbox' ? 'Inbox' : findCategory(db, owner, requested)?.name);
    if (requested && !existing && !allowNewCategory) return;
    const category = requested && existing !== 'Inbox' && requested.trim().toLowerCase() !== 'inbox'
      ? ensureCategory(db, owner, existing || requested) : undefined;
    const entry = addEntry(owner, draft.state.originalText, db, {
      classification: { ...decision.classification, project: category?.name },
      source: draft.state.source,
    });
    remove.run(owner, revision);
    return entry;
  });

  const confirmAction = db.transaction((owner: string, revision: string) => {
    const draft = get(owner);
    if (!draft || draft.revision !== revision || !draft.state.source || draft.state.reminder) return;
    const decision = getDecision(draft);
    if (decision?.action !== 'create_category' && decision?.action !== 'update_entry' && decision?.action !== 'plan') return;
    const plan = decision.action === 'plan' ? decision.steps
      : decision.action === 'create_category' ? [{ tool: 'create_category' as const, name: decision.name }]
        : [{ tool: 'update_entry' as const, entryId: decision.entryId, status: decision.status, category: decision.category }];
    const expired = !draft.state.expiresAt || draft.state.expiresAt < Date.now();
    const result = expired ? { action: 'expired' as const } : executePlan(db, owner, plan,
      draft.state.targetVersions ?? (draft.state.targetVersion && decision.action === 'update_entry' ? { [decision.entryId]: draft.state.targetVersion } : {}),
      draft.state.targetReminderVersions ?? {});
    logAgentAction(db, owner, revision, decision.action, plan, result);
    // Even failed/expired plans are retired, never re-run against changed data.
    remove.run(owner, revision);
    return result;
  });

  const schedule = db.prepare(`
    INSERT INTO reminders (entry_id, owner_id, chat_id, due_at, time_zone, next_attempt_at, data_policy)
    VALUES (?, ?, ?, ?, ?, ?, ai_policy(?))
  `);
  const confirmReminder = db.transaction((owner: string, revision: string, chatId: number) => {
    const draft = get(owner);
    const reminder = draft?.state.reminder;
    if (draft?.revision !== revision || !reminder || reminder.question || !reminder.draft.dueAt) return;
    const { dueAt, timeZone, title } = reminder.draft;
    if (dueAt <= Date.now()) return { expired: true } as const;
    const target = draft.state.targetEntry;
    if (target) {
      const entry = db.prepare(`SELECT id, title, status, updated_at FROM entries
        WHERE id = ? AND owner_id = ?`).get(target.id, owner) as
        { id: string; title: string; status: string; updated_at: string } | undefined;
      if (!entry || entry.updated_at !== target.updatedAt || entry.status !== 'active') {
        remove.run(owner, revision);
        return { stale: true } as const;
      }
      if (target.reminder) {
        const updated = db.prepare(`UPDATE reminders SET status = 'pending', due_at = ?, time_zone = ?,
            next_attempt_at = ?, lease_until = NULL, attempts = 0, telegram_message_id = NULL
          WHERE entry_id = ? AND owner_id = ? AND chat_id = ? AND due_at = ? AND status = ?
            AND status IN ('pending', 'sent', 'failed', 'cancelled')`)
          .run(dueAt, timeZone, dueAt, target.id, owner, chatId, target.reminder.dueAt, target.reminder.status);
        if (!updated.changes) { remove.run(owner, revision); return { stale: true } as const; }
      } else {
        const inserted = db.prepare(`INSERT OR IGNORE INTO reminders
          (entry_id, owner_id, chat_id, due_at, time_zone, next_attempt_at, data_policy)
          VALUES (?, ?, ?, ?, ?, ?, ai_policy(?))`)
          .run(target.id, owner, chatId, dueAt, timeZone, dueAt, owner);
        if (!inserted.changes) { remove.run(owner, revision); return { stale: true } as const; }
      }
      remove.run(owner, revision);
      return { expired: false, linked: true, title: entry.title, dueAt, timeZone } as const;
    }
    const entry = addEntry(owner, draft.state.originalText, db, {
      classification: { title, kind: 'task', tags: [], confidence: 1 },
      source: draft.state.source ?? 'rules',
    });
    schedule.run(entry.id, owner, chatId, dueAt, timeZone, dueAt, owner);
    remove.run(owner, revision);
    return { expired: false, linked: false, title, dueAt, timeZone } as const;
  });

  function guarded<A extends unknown[], T>(write: (owner: string, revision: string, ...args: A) => T) {
    return db.transaction((owner: string, revision: string, ...args: A) => {
      const allowed = db.prepare("SELECT 1 FROM telegram_drafts WHERE owner_id=? AND revision=? AND data_policy='cloud-eligible'").get(owner,revision);
      const draft = get(owner);
      if (draft?.state.localPreviewEpoch !== undefined) {
        const state = draft.state;
        if ((state.previewDelivery && state.previewDelivery.phase!=='active') || allowed || draft.revision !== revision || !isTelegramUserAllowed(owner) ||
            state.source !== 'local' || !draft.messageId || !state.expiresAt || state.expiresAt <= Date.now() ||
            state.localPreviewEpoch !== ownerEpoch(db, owner) ||
            (state.reminder && String(args[0]) !== owner)) return;
      }
      return deriving(db,owner,!allowed,() => write(owner,revision,...args));
    });
  }
  return {
    get,
    begin,
    confirm: guarded(confirm),
    confirmAction: guarded(confirmAction),
    confirmReminder: guarded(confirmReminder),
    claim: (id: number) => claimUpdate.run(id, new Date().toISOString()).changes === 1,
    update: (owner: string, revision: string, state: ConversationState) => update.run(JSON.stringify(state), owner, revision).changes === 1,
    attach: (owner: string, revision: string, messageId: number) => attach.run(messageId, owner, revision).changes === 1,
    remove: (owner: string, revision: string) => remove.run(owner, revision),
  };
}

function ownerEpoch(db: Database, owner: string) {
  return db.prepare('SELECT epoch FROM ai_scope WHERE owner_id=?').pluck().get(owner) as number;
}

// Synthetic adapter only. The caller authenticates the private chat and owns
// the draft revision, clock, timezone and preview message ID.
export function prepareLocalPreview(db: Database, owner: string, revision: string, zone: string, query = '') {
  const standalone = () => !db.prepare("SELECT 1 FROM local_jobs WHERE owner=? AND task='planner' AND target=?")
    .get(owner,revision);
  const p = buildPreview(db,owner,revision,zone,query);
  if (!p || !standalone()) return;
  return {prompt:p.prompt, preview(response:string) {
    const view=p.preview(response);
    if (!view) return;
    return {revision:view.revision,state:view.state,install(messageId:number){
      if (db.inTransaction) return false;
      return db.transaction(()=>standalone() && view.apply(messageId)===1).immediate();
    }};
  }};
}

function buildPreview(db: Database, owner: string, revision: string, zone: string, query: string) {
  if (db.inTransaction || !isTelegramUserAllowed(owner) || !/^[1-9]\d{0,15}$/.test(owner)) return;
  const read = () => db.prepare(`SELECT state FROM telegram_drafts WHERE owner_id=? AND revision=?
    AND message_id IS NULL AND data_policy='local-only'`).pluck().get(owner, revision);
  const epoch = ownerEpoch(db, owner);
  const raw = read();
  if (typeof raw !== 'string' || !Number.isSafeInteger(epoch + 1)) return;
  const state: ConversationState = JSON.parse(raw);
  const text = state.originalText;
  const sentAt = state.turns[0]?.sentAt;
  if (!sentAt || sentAt > Date.now() || text.length > 1600 || query.length > 180 || !text.includes(query) ||
      raw !== JSON.stringify({originalText:text, turns:[{text,sentAt}]})) return;
  const expiresAt = sentAt + AGENT_CONFIRM_TTL_MS;
  const current = () => isTelegramUserAllowed(owner) && Date.now() < expiresAt &&
    read() === raw && ownerEpoch(db, owner) === epoch;
  if (!current()) return;
  const memory = query ? searchMemory(db, owner, query, 'local') : undefined;
  if (query && !memory?.current()) return;
  const planner = localPlanner(db, owner, {text, sentAt, timeZone:zone, prior:[],
    ids:memory?.hits.map(hit => hit.id) ?? []});
  if (!planner || !current()) return;

  return {prompt:planner.prompt, current, epoch, expiresAt, preview(response: string) {
    const plan = planner.parse(response);
    if (!plan?.requiresPreview || !current()) return;
    const next = randomUUID();
    // The single CAS update below advances the owner epoch once.
    const encoded = JSON.stringify({
      originalText:text, turns:[{text,sentAt,decision:plan.decision}], source:'local',
      reminder:plan.reminder, targetVersions:plan.targetVersions, expiresAt, localPreviewEpoch:epoch+1,
    } satisfies ConversationState);
    return {revision:next, state:JSON.parse(encoded) as ConversationState, apply(messageId: number|null, job?:string) {
      if (!db.inTransaction || !current()) return 0;
      if (job ? messageId!==null : !messageId || !Number.isSafeInteger(messageId) || messageId<=0) return 0;
      const value=job ? JSON.stringify({...JSON.parse(encoded),previewDelivery:{job,phase:'pending'}}) : encoded;
      return db.prepare(`UPDATE telegram_drafts SET revision=?, message_id=?, state=?
        WHERE owner_id=? AND revision=? AND message_id IS NULL AND data_policy='local-only'`)
        .run(next, messageId, value, owner, revision).changes;
    }};
  }};
}

// Injected test peer only. The caller authenticates the private chat and peer.
// The preview reference is supplied by the trusted fixture, never by the model.
export interface PlannerFixture {
  owner:string; device:string; boot:string; timeoutMs:number;
  admit(offer:Readonly<Offer>):Promise<{lease:string;status:'busy'|'unavailable'|'ready';reservation?:string}>;
  infer(key:Readonly<Issued>,prompt:string):Promise<{lease:string;reservation:string;raw:string}>;
  reference?(revision:string):{owner:string;revision:string;messageId:number}|undefined;
}

export async function runPlannerJob(db:Database, owner:string, revision:string, zone:string,
  query:string, peer:PlannerFixture) {
  const {device,boot,timeoutMs}=peer;
  const authorized=()=>peer.owner===owner && peer.device===device && peer.boot===boot && isTelegramUserAllowed(owner);
  if(db.inTransaction || !authorized() || !uuid(device) || !uuid(boot) ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>10000) return 'refused';
  const p=buildPreview(db,owner,revision,zone,query);
  if(!p) return 'refused';
  const jobs=localJobs(db);
  const prior=db.prepare("SELECT job FROM local_jobs WHERE owner=? AND task='planner' AND target=?")
    .pluck().get(owner,revision) as string|undefined;
  const job=prior ? jobs.lookup(owner,prior) : jobs.enqueue(owner,'planner',revision,p.expiresAt);
  if(!job || job.scope!==p.epoch || job.deadline!==p.expiresAt || !p.current()) return 'refused';
  const offer=jobs.offer(job,device,boot);
  if(!offer) return 'refused';
  let issued:Issued|undefined;
  try {
    const grant=await bounded(peer.admit(Object.freeze({...offer})),timeoutMs);
    if(!authorized() || !p.current() || grant.lease!==offer.lease) return 'refused';
    const reservation=grant.reservation;
    if(grant.status!=='ready' || !reservation || !uuid(reservation))
      return jobs.busy(offer) ? 'deferred' : 'refused';
    try { issued=jobs.issue(offer,reservation); } catch { return 'unknown'; }
    if(!issued) return 'refused';
    if(!authorized() || !p.current()) return 'unknown';
    const answer=await bounded(peer.infer(Object.freeze({...issued}),p.prompt),timeoutMs);
    if(!authorized() || answer.lease!==issued.lease || answer.reservation!==reservation) return 'unknown';
    const view=p.preview(answer.raw);
    if(!view) return 'unknown';
    const digest=createHash('sha256').update(JSON.stringify([issued.job,reservation,view.revision,answer.raw])).digest('hex');
    if(jobs.complete(issued,digest,()=>view.apply(null,job.job))!=='completed') return 'unknown';
    issued=undefined;
    if(!peer.reference) return 'pending';
    // Compatibility with A4b's trusted synchronous private-chat reference fixture.
    return deliverPreview(db,owner,view.revision,async request=>{
      if(!authorized()) return;
      const ref=peer.reference!(request.revision);
      if(!ref || !authorized()) return;
      return {...ref,nonce:request.nonce,chatType:'private'};
    });
  } catch {
    return issued ? 'unknown' : 'refused';
  } finally {
    if(issued) try { jobs.unknown(issued); } catch { /* issued remains a durable fence */ }
  }
}

type PreviewRequest={owner:string;revision:string;nonce:string;state:ConversationState};
type PreviewAck=Omit<PreviewRequest,'state'> & {chatType:'private';messageId:number};

// Trusted fixture must correlate one private send with its own response.
// Never retry issued: a missing ACK cannot distinguish a crash from a lost reply.
export async function deliverPreview(db:Database,owner:string,revision:string,
  send:(request:PreviewRequest)=>Promise<PreviewAck|undefined>,
  edit?:(ack:PreviewAck,state:ConversationState)=>Promise<boolean>) {
  if(db.inTransaction || !uuid(revision)) return 'refused';
  const nonce=randomUUID();
  function advance(ack?:PreviewAck, edited=false) {
    const previous=edited ? ack!.messageId : null;
    if(db.inTransaction) return;
    return db.transaction(()=>{
      if(!isTelegramUserAllowed(owner)) return;
      const raw=db.prepare(`SELECT state FROM telegram_drafts WHERE owner_id=? AND revision=?
        AND message_id IS ? AND data_policy='local-only'`).pluck().get(owner,revision,previous);
      if(typeof raw!=='string') return;
      const state=JSON.parse(raw) as ConversationState;
      const delivery=state.previewDelivery;
      const epoch=ownerEpoch(db,owner);
      if(!delivery || delivery.phase!==(edited?'editing':ack?'issued':'pending') || (ack && delivery.nonce!==nonce) ||
        state.source!=='local' || !state.expiresAt || Date.now()>=state.expiresAt ||
        state.localPreviewEpoch!==epoch || !Number.isSafeInteger(epoch+1) ||
        !db.prepare(`SELECT 1 FROM local_jobs WHERE job=? AND owner=? AND task='planner'
          AND state='completed' AND receipt IS NOT NULL AND cloudEligible=0 AND deadline=? AND scope=?`)
          .get(delivery.job,owner,state.expiresAt,epoch-(edited?3:ack?2:1))) return;
      if(ack && (ack.owner!==owner || ack.chatType!=='private' || ack.revision!==revision ||
        ack.nonce!==nonce || !Number.isSafeInteger(ack.messageId) || ack.messageId<=0)) return;
      state.localPreviewEpoch=epoch+1;
      state.previewDelivery={job:delivery.job,nonce,phase:!ack?'issued':edit&&!edited?'editing':'active'};
      const saved=db.prepare(`UPDATE telegram_drafts SET state=?,message_id=?
        WHERE owner_id=? AND revision=? AND state=? AND message_id IS ?`)
        .run(JSON.stringify(state),ack?.messageId??null,owner,revision,raw,previous);
      if(saved.changes!==1 || ownerEpoch(db,owner)!==epoch+1) throw Error('Preview transition failed');
      return state;
    }).immediate();
  }
  try {
    const state=advance();
    if(!state) return 'refused';
    const ack=await bounded(send({owner,revision,nonce,state}),10000);
    if(!ack) return 'unknown';
    const delivered=advance(ack);
    if(!delivered) return 'unknown';
    if(edit && (await bounded(edit(Object.freeze({...ack}),delivered),10000)!==true || !advance(ack,true)))
      return 'unknown';
    return 'installed';
  } catch { return 'unknown'; }
}

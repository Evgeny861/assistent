import { randomUUID, randomInt } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { eligibleContext, pinPolicy } from './dataPolicy.js';
import { cloudAllowed } from './llmProvider.js';

// Internal transition ledger only. No prompts, payloads or bearer credentials.
export const localJobSchema = `
  CREATE TABLE local_jobs(
    job TEXT PRIMARY KEY, owner TEXT NOT NULL, task TEXT NOT NULL CHECK(task IN ('classifier','planner')),
    target TEXT NOT NULL, revision TEXT NOT NULL, scope INTEGER NOT NULL, deadline INTEGER NOT NULL,
    cloudEligible INTEGER NOT NULL CHECK(cloudEligible IN (0,1)),
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN
      ('pending','offered','deferred','issued','unknown','completed','cloud')),
    epoch INTEGER NOT NULL DEFAULT 0, lease TEXT UNIQUE, device TEXT, boot TEXT, reservation TEXT,
    untilMs INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0, receipt TEXT,
    UNIQUE(owner,task,target,revision)
  ) STRICT;`;

type Job = { job:string; owner:string; task:'classifier'|'planner'; target:string;
  revision:string; scope:number; deadline:number };
export type Offer = Job & { epoch:number; lease:string; device:string; boot:string };
export type Issued = Offer & { reservation:string };
type Row = Omit<Issued, "reservation"> & { reservation:string|null; cloudEligible:number; state:string; untilMs:number; retries:number; receipt:string|null };
export const uuid = (s:string) => typeof s === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(s);

export function localJobs(db: Database, clock = Date.now) {
  // Returning an issuance grant from a savepoint would allow rollback after dispatch.
  function atomic<T>(fn: () => T) {
    if (db.inTransaction) throw Error('Ledger requires an independent commit');
    return db.transaction(fn).immediate();
  }
  function source(owner:string, task:Job['task'], target:string) {
    return db.prepare(task === 'classifier'
      ? `SELECT e.updated_at revision,s.epoch scope FROM entries e JOIN ai_scope s ON s.owner_id=e.owner_id
         WHERE e.owner_id=? AND e.id=? AND e.ai_state='pending'`
      : `SELECT d.revision,s.epoch scope FROM telegram_drafts d JOIN ai_scope s ON s.owner_id=d.owner_id
         WHERE d.owner_id=? AND d.revision=?`).get(owner,target) as Pick<Job,'revision'|'scope'>|undefined;
  }
  function match(key:Job) {
    const r = db.prepare('SELECT * FROM local_jobs WHERE job=?').get(key.job) as Row|undefined;
    return r && r.owner===key.owner && r.task===key.task && r.target===key.target &&
      r.revision===key.revision && r.scope===key.scope && r.deadline===key.deadline ? r : undefined;
  }
  function current(r:Row, now:number) {
    const src = source(r.owner,r.task,r.target);
    return now < r.deadline && src?.revision===r.revision && src.scope===r.scope;
  }
  function exact(key:Offer) {
    const r = match(key);
    return r && r.lease && r.lease===key.lease && r.epoch===key.epoch &&
      r.device===key.device && r.boot===key.boot ? r : undefined;
  }
  function offered(key:Offer, now:number) {
    const r = exact(key);
    return r?.state==='offered' && now<r.untilMs && current(r,now) ? r : undefined;
  }
  function cloudPermitted(r:Row) {
    return r.task==='classifier' && r.cloudEligible===1 &&
      cloudAllowed(pinPolicy(db,r.owner,{}, {entry:r.target})) &&
      eligibleContext(db,r.owner,[{id:r.target}],[]);
  }
  // The winning commit alone returns a grant. Old cloud rows without
  // a reservation remain terminal and can never be upgraded or resumed.
  function closeOffer(key:Offer, reservation:string|null, stillValid?:()=>boolean) {
    return atomic(() => {
      const now=clock(), r=offered(key,now);
      if (!r || !cloudPermitted(r) || (stillValid && !stillValid())) return false;
      return db.prepare(`UPDATE local_jobs SET state='cloud',epoch=epoch+1,reservation=?,untilMs=?
        WHERE job=? AND state='offered'`).run(reservation,Math.min(now+60000,r.deadline),r.job).changes===1;
    });
  }
  return {
    enqueue(owner:string, task:Job['task'], target:string, deadline:number, policy: 'local-only'|'entry-only' = 'local-only'): Job|undefined {
      return atomic(() => {
        if (!uuid(target) || !Number.isSafeInteger(deadline) || deadline<=clock()) return;
        const src = source(owner,task,target);
        if (!src || !Number.isSafeInteger(src.scope)) return;
        const key = { job:randomUUID(), owner, task, target, ...src, deadline };
        const cloudEligible = Number(policy==='entry-only' && task==='classifier' &&
          cloudAllowed(pinPolicy(db,owner,{}, {entry:target})));
        const added = db.prepare(`INSERT INTO local_jobs(job,owner,task,target,revision,scope,deadline,cloudEligible)
          VALUES(@job,@owner,@task,@target,@revision,@scope,@deadline,@cloudEligible)
          ON CONFLICT(owner,task,target,revision) DO NOTHING`).run({...key,cloudEligible});
        return added.changes ? key : undefined;
      });
    },
    // Revalidate only an unissued logical revision. Never extend the deadline
    // or reuse a previously offered lease, even on the same device.
    refresh(key:Job): Job|undefined {
      return atomic(() => {
        const r=match(key);
        if (!r || !['pending','deferred','offered'].includes(r.state) ||
            r.reservation!==null || r.receipt!==null || clock()>=r.deadline) return;
        const src=source(r.owner,r.task,r.target);
        if (!src || src.revision!==r.revision || !Number.isSafeInteger(src.scope) || src.scope<=r.scope) return;
        const cloudEligible=Number(r.cloudEligible===1 && r.task==='classifier' &&
          cloudAllowed(pinPolicy(db,r.owner,{}, {entry:r.target})));
        db.prepare(`UPDATE local_jobs SET scope=?,cloudEligible=?,epoch=epoch+1,
          lease=NULL,device=NULL,boot=NULL,
          state=CASE WHEN state='deferred' THEN 'deferred' ELSE 'pending' END,
          untilMs=CASE WHEN state='deferred' THEN untilMs ELSE 0 END
          WHERE job=?`).run(src.scope,cloudEligible,r.job);
        return {job:r.job,owner:r.owner,task:r.task,target:r.target,
          revision:r.revision,scope:src.scope,deadline:r.deadline};
      });
    },
    offer(key:Job, device:string, boot:string): Offer|undefined {
      return atomic(() => {
        const r=match(key), now=clock();
        if (!r || !uuid(device) || !uuid(boot) || !current(r,now) || now<r.untilMs ||
            !['pending','deferred','offered'].includes(r.state)) return;
        const lease=randomUUID();
        db.prepare(`UPDATE local_jobs SET state='offered',epoch=epoch+1,device=?,boot=?,lease=?,untilMs=?
          WHERE job=?`).run(device,boot,lease,Math.min(now+10000,r.deadline),r.job);
        return { ...key, epoch:r.epoch+1, lease, device, boot };
      });
    },
    busy(key:Offer, scheduleEntry=false) {
      return atomic(() => {
        const now=clock(), r=offered(key,now);
        if (!r) return false;
        const delay=Math.min(1800000,30000*2**r.retries + randomInt(5000));
        db.prepare("UPDATE local_jobs SET state='deferred',retries=retries+1,untilMs=? WHERE job=?")
          .run(now+delay,r.job);
        if (scheduleEntry) {
          if (r.task!=='classifier' || db.prepare(`UPDATE entries SET next_ai_at=? WHERE owner_id=? AND id=?
            AND updated_at=? AND ai_state='pending'`).run(new Date(now+delay).toISOString(),r.owner,r.target,r.revision).changes!==1)
            throw Error('Stale deferral');
        }
        return true;
      });
    },
    issue(key:Offer,reservation:string): Issued|undefined {
      return atomic(() => {
        const now=clock(), r=offered(key,now);
        if (!r || !uuid(reservation)) return;
        db.prepare("UPDATE local_jobs SET state='issued',reservation=?,untilMs=? WHERE job=?")
          .run(reservation,Math.min(now+60000,r.deadline),r.job);
        return {...key,reservation};
      });
    },
    // Only an authenticated explicit pre-body refusal may call this operation.
    // Only the single entry, without additional context, is eligible in v1.
    unavailable(key:Offer) { return closeOffer(key,null); },
    issueCloudClassifier(offer:Offer, stillValid?:()=>boolean) {
      const reservation=randomUUID();
      if (!closeOffer(offer,reservation,stillValid)) return;
      const key={...offer,epoch:offer.epoch+1,reservation};
      try {
        const payload=atomic(() => {
          const r=exact(key), now=clock();
          if (!r || r.state!=='cloud' || r.reservation!==reservation || now>=r.untilMs ||
              !current(r,now) || !cloudPermitted(r)) return;
          const body=db.prepare(`SELECT original_text text,tags FROM entries WHERE owner_id=? AND id=?
            AND updated_at=? AND ai_state='pending' AND data_policy='cloud-eligible'
            AND length(CAST(original_text AS BLOB)) BETWEEN 1 AND 65536`)
            .get(r.owner,r.target,r.revision) as {text:string;tags:string}|undefined;
          return body && {key,...body};
        });
        if (!payload) this.unknown(key);
        return payload;
      } catch (error) { this.unknown(key); throw error; }
    },
    issueClassifier(offer:Offer, reservation:string) {
      if (offer.task!=="classifier") return;
      const key=this.issue(offer,reservation);
      if (!key) return;
      try {
        const payload=atomic(() => {
          const r=exact(key), now=clock();
          if (!r || r.task!=='classifier' || r.state!=='issued' || r.reservation!==key.reservation ||
              now>=r.untilMs || !current(r,now)) return;
          const body=db.prepare(`SELECT original_text text,tags FROM entries WHERE owner_id=? AND id=? AND updated_at=?
            AND ai_state='pending' AND data_policy IN ('local-only','cloud-eligible')`)
            .get(r.owner,r.target,r.revision) as {text:string;tags:string}|undefined;
          return body && {key,...body};
        });
        if (!payload?.text) this.unknown(key);
        return payload;
      } catch (error) { this.unknown(key); throw error; }
    },
    complete(key:Issued,digest:string, apply?:()=>number) {
      return atomic(() => {
        const r=exact(key), now=clock();
        if (!r || !r.reservation || r.reservation!==key.reservation || typeof digest!=='string' || !/^[a-f0-9]{64}$/.test(digest)) return false;
        if (r.state==='completed') return r.receipt===digest ? 'duplicate' : false;
        if ((r.state!=='issued' && r.state!=='cloud') || now>=r.untilMs || !current(r,now) ||
            (r.state==='cloud' && (!apply || !cloudPermitted(r)))) return false;
        if (apply && apply()!==1) throw Error('Classification not applied');
        if (db.prepare("UPDATE local_jobs SET state='completed',receipt=? WHERE job=? AND state=?").run(digest,r.job,r.state).changes!==1)
          throw Error('Receipt not committed');
        return 'completed';
      });
    },
    unknown(key:Issued) {
      return atomic(() => {
        const r=exact(key);
        if (!r?.reservation || !['issued','cloud'].includes(r.state) || r.reservation!==key.reservation) return false;
        db.prepare("UPDATE local_jobs SET state='unknown' WHERE job=?").run(r.job);
        return true;
      });
    },
    // Explicit single-writer startup reconciliation, never on opening a second connection.
    recover() {
      return atomic(() => db.prepare("UPDATE local_jobs SET state='unknown' WHERE state='issued' OR (state='cloud' AND reservation IS NOT NULL)").run().changes);
    },
    lookup(owner:string, job:string) {
      return db.prepare("SELECT job,owner,task,target,revision,scope,deadline FROM local_jobs WHERE owner=? AND job=?")
        .get(owner,job) as Job|undefined;
    },
    state(key:Job) { return match(key)?.state; },
  };
}

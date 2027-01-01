// Explicit test setup only. One device per isolated database. No production migration.
import type { Database } from 'better-sqlite3';
import { z } from 'zod';

const registration=z.object({
  owner:z.string().regex(/^[1-9]\d{0,18}$/),device:z.string().uuid(),boot:z.string().uuid(),
  task:z.enum(['planner','classifier']),fingerprint256:z.string().regex(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/)
}).strict();
type Registration=z.infer<typeof registration>;

export function initLabPermits(db:Database){
  db.exec(`
    CREATE TABLE lab_permits(
      epoch INTEGER PRIMARY KEY, owner TEXT NOT NULL, device TEXT NOT NULL,
      boot TEXT NOT NULL, task TEXT NOT NULL, fingerprint256 TEXT UNIQUE
    ) STRICT;
    CREATE TRIGGER lab_append BEFORE INSERT ON lab_permits
    WHEN NEW.epoch != (SELECT coalesce(max(epoch),0)+1 FROM lab_permits)
      OR EXISTS(SELECT 1 FROM lab_permits WHERE owner!=NEW.owner OR device!=NEW.device
        OR fingerprint256=NEW.fingerprint256)
    BEGIN SELECT RAISE(ABORT,'invalid registration'); END;
    CREATE TRIGGER lab_keep BEFORE DELETE ON lab_permits BEGIN SELECT RAISE(ABORT,'immutable'); END;
    CREATE TRIGGER lab_fixed BEFORE UPDATE ON lab_permits BEGIN SELECT RAISE(ABORT,'immutable'); END;
  `);
}

// A null fingerprint tombstones the current registration. Never reuse a certificate.
export function changeLabPermit(db:Database,expected:number,permit:Registration,revoke=false){
  if(db.inTransaction || !Number.isSafeInteger(expected) || expected<0 ||
    !Number.isSafeInteger(expected+1)) return false;
  const p=registration.parse(permit);
  return db.transaction(()=>{
    const last=db.prepare('SELECT * FROM lab_permits ORDER BY epoch DESC LIMIT 1').get() as
      (Registration & {epoch:number})|undefined;
    if((last?.epoch??0)!==expected || (last && (last.owner!==p.owner || last.device!==p.device))) return false;
    if(revoke && (!last || last.fingerprint256!==p.fingerprint256 || last.boot!==p.boot || last.task!==p.task)) return false;
    if(!revoke && db.prepare('SELECT 1 FROM lab_permits WHERE fingerprint256=?').get(p.fingerprint256)) return false;
    db.prepare('INSERT INTO lab_permits VALUES(?,?,?,?,?,?)')
      .run(expected+1,p.owner,p.device,p.boot,p.task,revoke?null:p.fingerprint256);
    return true;
  }).immediate();
}

export function pinLabPermit(db:Database){
  const latest=()=>{
    if(db.inTransaction) return;
    const row=db.prepare('SELECT * FROM lab_permits ORDER BY epoch DESC LIMIT 1').get();
    return registration.extend({epoch:z.number().int().positive().safe()}).safeParse(row).data;
  };
  const initial=latest();
  const pinned=initial && Object.freeze(initial);
  let retired=false;
  return ()=>{
    if(!pinned || retired) return;
    try {
      const current=latest();
      if(current && Object.entries(pinned).every(([k,v])=>Reflect.get(current,k)===v)) return pinned;
    } catch { /* unavailable evidence retires the pin */ }
    retired=true;
  };
}

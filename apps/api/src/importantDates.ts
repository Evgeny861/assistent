import type { Database } from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { reminderWallTime } from './reminderTime.js';

export const importantDateSchema = `
  CREATE TABLE important_dates (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
    month INTEGER NOT NULL CHECK(month BETWEEN 1 AND 12),
    day INTEGER NOT NULL CHECK(day BETWEEN 1 AND 31),
    time_zone TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    schedule INTEGER NOT NULL DEFAULT 1,
    data_policy TEXT NOT NULL DEFAULT 'local-only' CHECK(data_policy='local-only'),
    PRIMARY KEY(owner_id,id)
  ) STRICT;
  CREATE TABLE date_preparations (
    owner_id TEXT NOT NULL, event_id TEXT NOT NULL, schedule INTEGER NOT NULL,
    year INTEGER NOT NULL CHECK(year BETWEEN 1000 AND 9999),
    status TEXT NOT NULL CHECK(status IN ('done','deferred')),
    until_ms INTEGER, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
    CHECK((status='done' AND until_ms IS NULL) OR
          (status='deferred' AND until_ms IS NOT NULL AND until_ms>0)),
    PRIMARY KEY(owner_id,event_id,schedule,year),
    FOREIGN KEY(owner_id,event_id) REFERENCES important_dates(owner_id,id)
  ) STRICT;
`;

function localDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 ? date.toISOString().slice(0, 10) : null;
}

const input = z.object({
  title: z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001f]+$/),
  month: z.number().int().min(1).max(12),
  day: z.number().int().min(1).max(31),
  timeZone: z.string().max(80).regex(/^(UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/).transform((zone, ctx) => {
    try { return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone; }
    catch { ctx.addIssue({code:'custom', message:'Invalid time zone'}); return z.NEVER; }
  }),
}).strict().refine(v => localDate(2000, v.month, v.day) !== null, 'Invalid calendar date');

type AnnualDate = z.input<typeof input>;
type Event = AnnualDate & { id: string; revision: number; schedule: number };
const preparation = z.union([
  z.object({status:z.literal('done')}).strict(),
  z.object({status:z.literal('deferred'), untilMs:z.number().int().positive().max(253402300799999)}).strict(),
]);
type Preparation = z.infer<typeof preparation>;

// The caller supplies the authenticated owner. No caller-supplied policy or chat routing.
export function importantDates(db: Database, owner: string) {
  z.string().regex(/^(local-dev|[1-9][0-9]{0,18})$/).parse(owner);
  const fields = 'id,title,month,day,time_zone AS timeZone,revision,schedule';
  const get = (id: string) => db.prepare(`SELECT ${fields} FROM important_dates
    WHERE owner_id=? AND id=?`).get(owner,id) as Event | undefined;

  function occurrence(id: string, year: number) {
    z.number().int().min(1000).max(9999).parse(year);
    // Read the event and its current schedule's preparation in a single snapshot.
    const row = db.prepare(`SELECT e.id,e.title,e.month,e.day,e.time_zone AS timeZone,
      e.revision,e.schedule,p.status,p.until_ms AS untilMs,p.revision AS preparationRevision
      FROM important_dates e LEFT JOIN date_preparations p
      ON p.owner_id=e.owner_id AND p.event_id=e.id AND p.schedule=e.schedule AND p.year=?
      WHERE e.owner_id=? AND e.id=?`).get(year,owner,id) as (Event & {
        status:'deferred'|'done'|null; untilMs:number|null; preparationRevision:number|null
      }) | undefined;
    if (!row) return;
    const {status,untilMs,preparationRevision,...event} = row;
    const date = localDate(year,event.month,event.day);
    if (!date) return; // February 29 only occurs in leap years.
    return {event,date,status:status ?? 'open' as const,untilMs,preparationRevision:preparationRevision ?? 0};
  }

  const prepare = db.transaction((id:string, revision:number, year:number, expectedPreparationRevision:number, change:Preparation) => {
    const current = occurrence(id,year);
    if (!current || current.event.revision !== revision || current.preparationRevision !== expectedPreparationRevision || current.status === 'done') return false;
    const state = preparation.parse(change);
    const until = state.status === 'deferred' ? state.untilMs : null;
    if (until !== null && (until <= Date.now() || reminderWallTime(until,current.event.timeZone).date > current.date))
      return false;
    db.prepare(`INSERT INTO date_preparations(owner_id,event_id,schedule,year,status,until_ms)
      VALUES (?,?,?,?,?,?) ON CONFLICT(owner_id,event_id,schedule,year)
      DO UPDATE SET status=excluded.status,until_ms=excluded.until_ms,revision=date_preparations.revision+1`)
      .run(owner,id,current.event.schedule,year,state.status,until);
    return true;
  });
  return {
    get, occurrence, prepare:prepare.immediate,
    create(value:AnnualDate) {
      const v = input.parse(value);
      return db.prepare(`INSERT INTO important_dates(owner_id,id,title,month,day,time_zone)
        VALUES (?,?,?,?,?,?) RETURNING ${fields}`)
        .get(owner,randomUUID(),v.title,v.month,v.day,v.timeZone) as Event;
    },
    edit(id:string, revision:number, value:AnnualDate) {
      const v = input.parse(value);
      return db.prepare(`UPDATE important_dates SET
        schedule=schedule+(month<>@month OR day<>@day OR time_zone<>@timeZone),
        title=@title,month=@month,day=@day,time_zone=@timeZone,revision=revision+1
        WHERE owner_id=@owner AND id=@id AND revision=@revision RETURNING ${fields}`)
        .get({...v,owner,id,revision}) as Event | undefined;
    },
  };
}

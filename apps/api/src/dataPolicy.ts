import { isTelegramUserAllowed } from './auth.js';
import type { Database } from 'better-sqlite3';
import type { Routing } from './llmProvider.js';

// All current sources used in provider prompts. Logs are write-only for inference.
const inputs = ['entries', 'categories', 'reminders', 'telegram_drafts', 'telegram_search_results'];

export function migratePolicy(db: Database) {
  db.exec(`CREATE TABLE ai_scope (
    owner_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, blocked INTEGER NOT NULL
  )`);
  for (const table of inputs) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN data_policy TEXT NOT NULL DEFAULT 'local-only'
        CHECK(data_policy IN ('local-only','cloud-eligible'));
      INSERT OR IGNORE INTO ai_scope SELECT DISTINCT owner_id,1,1 FROM ${table};
      CREATE TRIGGER ${table}_owner BEFORE UPDATE ON ${table}
        WHEN NEW.owner_id IS NOT OLD.owner_id OR
          (OLD.data_policy='local-only' AND NEW.data_policy!='local-only')
        BEGIN SELECT RAISE(ABORT,'Invalid policy change'); END;`);
    for (const event of ['INSERT','UPDATE','DELETE']) {
      const row = event === 'DELETE' ? 'OLD' : 'NEW';
      db.exec(`CREATE TRIGGER ${table}_policy_${event} AFTER ${event} ON ${table}
        BEGIN
          INSERT INTO ai_scope VALUES (${row}.owner_id,1,${row}.data_policy!='cloud-eligible')
          ON CONFLICT(owner_id) DO UPDATE SET epoch=epoch+1, blocked=max(blocked,excluded.blocked);
        END;`);
    }
  }
}

export function configurePolicy(db: Database) {
  db.function('ai_policy', (owner: unknown) => {
    if (typeof owner !== 'string' || !/^[1-9][0-9]*$/.test(owner) || !isTelegramUserAllowed(owner) ||
        owner !== process.env.AI_CLOUD_OWNER_ID ||
        ![undefined,'auto'].includes(process.env.AI_PROVIDER_POLICY)) return 'local-only';
    return 'cloud-eligible';
  });
  db.exec('CREATE TEMP TABLE private_derivation(owner_id TEXT PRIMARY KEY)');
  for (const table of inputs) {
    const dependency = table === 'entries'
      ? "NEW.category_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categories WHERE id=NEW.category_id AND owner_id=NEW.owner_id AND data_policy='cloud-eligible')"
      : table === 'telegram_drafts'
        ? `json_type(NEW.state,'$.replyContext') IS NOT NULL OR
          (json_type(NEW.state,'$.targetEntry') IS NOT NULL AND NOT EXISTS
            (SELECT 1 FROM entries WHERE id=json_extract(NEW.state,'$.targetEntry.id')
              AND owner_id=NEW.owner_id AND data_policy='cloud-eligible'))`
        : table === 'reminders' || table === 'telegram_search_results'
          ? "NOT EXISTS (SELECT 1 FROM entries WHERE id=NEW.entry_id AND owner_id=NEW.owner_id AND data_policy='cloud-eligible')"
          : '0';
    for (const event of ['INSERT', 'UPDATE']) db.exec(`CREATE TEMP TRIGGER tighten_${table}_${event}
      AFTER ${event} ON main.${table} WHEN NEW.data_policy='cloud-eligible'
      AND (ai_policy(NEW.owner_id)='local-only' OR (${dependency})
        OR EXISTS (SELECT 1 FROM private_derivation WHERE owner_id=NEW.owner_id))
      BEGIN UPDATE ${table} SET data_policy='local-only' WHERE rowid=NEW.rowid; END;`);
  }
}

// Synchronous only. Enclose confirmation and its derived writes in the same transaction.
export function deriving<T>(db: Database, owner: string, restricted: boolean, write: () => T): T {
  if (!restricted) return write();
  return db.transaction(() => {
    db.prepare('INSERT INTO private_derivation VALUES (?)').run(owner);
    try { return write(); }
    finally { db.prepare('DELETE FROM private_derivation WHERE owner_id=?').run(owner); }
  })();
}

type Target = { entry: string } | { revision: string };

// The owner epoch detects every intervening mutation, including deletion and
// reinsertion. The old aggregate blocked bit is not an input to authorization.
export function pinPolicy(db: Database, owner: string, route: Routing = {}, target?: Target): Routing {
  if (!target) return { ...route, permitted: () => false };
  const [table, column, key] = 'entry' in target
    ? ['entries','id',target.entry] : ['telegram_drafts','revision',target.revision];
  const read = db.prepare(`SELECT s.epoch FROM ai_scope s JOIN ${table} t ON t.owner_id=s.owner_id
    WHERE s.owner_id=? AND t.${column}=? AND t.data_policy='cloud-eligible'
      AND ai_policy(s.owner_id)='cloud-eligible'`).pluck();
  const epoch = read.get(owner,key);
  return { ...route, permitted: () => Number.isSafeInteger(epoch) &&
    (!route.permitted || route.permitted() === true) && read.get(owner,key) === epoch };
}

export function eligibleProjects(db: Database, owner: string) {
  return db.prepare(`SELECT name FROM categories WHERE owner_id=? AND data_policy='cloud-eligible'
    ORDER BY name COLLATE NOCASE`).pluck().all(owner) as string[];
}

export function eligibleContext(db: Database, owner: string, entries: { id: string }[], reminders: { entryId: string }[]) {
  const entry = db.prepare(`SELECT 1 FROM entries e WHERE e.owner_id=? AND e.id=? AND e.data_policy='cloud-eligible'
    AND (e.category_id IS NULL OR EXISTS (SELECT 1 FROM categories c WHERE c.id=e.category_id
      AND c.owner_id=e.owner_id AND c.data_policy='cloud-eligible'))`);
  const reminder = db.prepare("SELECT 1 FROM reminders WHERE owner_id=? AND entry_id=? AND data_policy='cloud-eligible'");
  return entries.every(row => entry.get(owner,row.id)) &&
    reminders.every(row => entry.get(owner,row.entryId) && reminder.get(owner,row.entryId));
}
